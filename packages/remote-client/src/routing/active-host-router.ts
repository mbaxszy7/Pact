import type {
  CollaborationSession,
  ConversationPatch,
  ImageWriteInput,
  ImageWriteState,
  ProjectFileReadInput,
  ProjectImageReadInput,
  RemoteAddedHost,
  RemoteRelayErrorCode,
  RemoteAllowedRpcMethod,
  RemoteHostCatalogEvent,
  RemoteHostCatalogSnapshot,
  RemoteProjectImageChunkInput,
  RemoteProjectImageChunkResult,
  RpcResult,
  RuntimeAgentId,
  CodeIntelligenceChanged,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPushEvent,
  SessionGroup,
  SessionGroupPage,
  SessionGroupPageCursor,
  SessionPage,
  SessionPageCursor,
  SessionPageScope,
  SessionSettingsEditorState,
  SessionSettingsInput,
} from '@pact/contracts'
import type { WorkspaceTarget, RemoteHostConnectionState, ConversationImage } from '@pact/contracts'
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import { isConfirmedHardRuntimeFailure, REMOTE_RPC_TIMEOUT_MS } from '@pact/contracts'
import { imageWriteInputSchema, REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS } from '@pact/contracts/images'

import type { RelayAuthMode, RelayWebSocketFactory } from '../transport/relay-socket.js'
import type {
  ClientIdentityInput,
  RemoteClientTransportOptions,
  RelayControlError,
} from '../transport/remote-client-transport.js'
import type { WorkspaceRpcClient } from './workspace-rpc-client.js'

import {
  REMOTE_MUTATION_METHODS,
  RemoteClientTransport,
} from '../transport/remote-client-transport.js'
import {
  decodedBase64ByteLength,
  flushImageChunks,
  IMAGE_UPLOAD_BUFFER_TTL_MS,
  IMAGE_UPLOAD_STEP_TIMEOUT_MS,
  MAX_REMOTE_IMAGE_SESSIONS,
  validateSealedImageWriteReply,
  type RemoteImageSession,
} from '../transport/remote-image-upload.js'
import {
  type HostTransportEntry,
  MAX_CONCURRENT_REMOTE_TRANSPORTS,
  oldestIdleStandby,
  recordStandbyReadinessInvalidation,
  waitForConnection,
} from './host-transport-pool.js'
import { RemoteInterestPropagator } from './remote-interest-propagator.js'
import { REMOTE_WORKSPACE_RPC_METHODS } from './remote-rpc-routes.js'

/**
 * Sidebar local catalog queries, project defaults, and archive/delete/organization actions ALWAYS
 * default to local Utility unless an explicit `targetHostKey: 'remote:<32hex>'` directs them to a remote host.
 */
const ALWAYS_LOCAL_SIDEBAR_METHODS = new Set<string>([
  'getProjectCatalog',
  'getSessionCatalog',
  'getSessionPage',
  'getSessionGroups',
  'getSessionGroup',
  'getSessionMembership',
  'locateSessionNavigation',
  'getProjectSessionDefaultsEditorState',
  'saveProjectSessionDefaults',
  'resetProjectSessionDefaults',
  'renameProject',
  'archiveProject',
  'restoreProject',
  'setSessionPinned',
  'createSessionGroup',
  'updateSessionGroup',
  'moveSessionGroup',
  'dissolveSessionGroup',
  'setSessionGroup',
  'setSessionSidebarHidden',
  'prepareWorkspaceArchive',
  'readWorkspaceArchive',
  'cancelWorkspaceArchive',
  'getSessionCreationState',
  'archiveSession',
  'restoreSession',
  'prepareDeleteSession',
  'confirmDeleteSession',
  'resolveNativeSession',
])

const SIDEBAR_TARGETABLE_RPC_KEYS = new Set([
  ...ALWAYS_LOCAL_SIDEBAR_METHODS,
  'readRemoteHostCatalog',
  'readUniversalSkillPreview',
  'listUniversalSkills',
  'renameSession',
])
// Creation defaults to local too, but needs workspace ownership on a remote host.
function defaultsToLocal(key: string): boolean {
  return (
    ALWAYS_LOCAL_SIDEBAR_METHODS.has(key) ||
    key === 'prepareSessionCreation' ||
    key === 'createSession'
  )
}

const REMOTE_TARGET_HOST_KEY_RE = /^remote:[a-f0-9]{32}$/u

function samePageScope(left: SessionPageScope, right: SessionPageScope): boolean {
  return (
    left.kind === right.kind &&
    (left.kind !== 'group' || (right.kind === 'group' && left.groupId === right.groupId))
  )
}

function unavailable(message: string): RpcResult<never> {
  return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message } }
}

function expiredImageUploadSession(): RpcResult<never> {
  return {
    ok: false,
    error: {
      code: 'RUNTIME_UNAVAILABLE',
      message: 'Image upload session expired or host connection changed.',
    },
  }
}

function connectionUnavailable(
  message = 'Remote host is not connected.',
  reason?: RemoteRelayErrorCode,
): RpcResult<never> {
  if (reason === 'incompatible_version') {
    return {
      ok: false,
      error: {
        code: 'RUNTIME_UNAVAILABLE',
        message: 'Incompatible Pact protocol version.',
        remoteFailure: 'incompatible',
      },
    }
  }
  return {
    ok: false,
    error: { code: 'RUNTIME_UNAVAILABLE', message, remoteFailure: 'connection_unavailable' },
  }
}

function invalidResponse(message: string): RpcResult<never> {
  return {
    ok: false,
    error: { code: 'RUNTIME_UNAVAILABLE', message, remoteFailure: 'invalid_response' },
  }
}

function superseded(): RpcResult<never> {
  return connectionUnavailable('Remote host connection was superseded.')
}

function skewConflict(): RpcResult<never> {
  return {
    ok: false,
    error: { code: 'CONFLICT', message: 'Remote session catalog changed while loading. Retry.' },
  }
}

// These methods choose a different implementation depending on the current workspace.
const DYNAMIC_WORKSPACE_METHODS = new Set<string>([
  'getRemoteTerminalCapabilities',
  'getSessionSettings',
  'readProjectFile',
  'readProjectImage',
  'recoverSessionOrganization',
  'releaseConversationInputs',
  'releaseProviderUsageOwner',
  'getDefaultSessionSettingsEditorState',
  'setConversationInterests',
  'readConversationImage',
  'chooseConversationImages',
  'writeConversationImage',
  'resolveCommentSource',
  'cancelSkillCatalog',
  'cancelProjectPreviewRead',
])

const UNSUPPORTED_REMOTELY_METHODS = new Set<string>([
  'setUniversalSkillEnabled',
  'approveUniversalSkill',
  'deleteUniversalSkill',
  'createBlankUniversalSkill',
  'inspectRemoteSkillUrl',
  'inspectLocalSkillDirectory',
  'readSkillImportReviewFile',
  'installReviewedSkill',
  'discardSkillImportReview',
  'pickAndInspectLocalSkillDirectory',
  'openGlobalSkillsFolder',
  'configureCodeIntelligenceServer',
  'selectCodeIntelligenceExecutable',
  'addProjectDirectory',
  'updateRuntimeExecutablePath',
  'setRuntimeAgentEnabled',
  'resetRuntimeExecutablePath',
  'saveDefaultSessionSettings',
  'writeTerminalInput',
  'ackTerminalOutput',
  'subscribeTerminal',
  'unsubscribeTerminal',
  'saveProjectScript',
  'deleteProjectScript',
  'reorderProjectScripts',
  'previewPackageJsonScripts',
  'stopProjectScript',
  'openInExternalEditor',
  'detectExternalEditors',
  'openProjectDirectory',
])

const WORKSPACE_TRANSIENT_RPC_KEYS = new Set<string>([
  'listProjectDirectory',
  'readCodeTrail',
  'listCodeReviewDecisions',
  'writeConversationInput',
  'claimTerminalControl',
  'readSkillDocument',
  'readUniversalSkillPreview',
  'readSkillChangeProposal',
  'attachCodeIntelligence',
  'releaseCodeIntelligence',
  'getCodeIntelligenceStatus',
  'reprobeCodeIntelligenceServer',
  'syncCodeIntelligenceDocuments',
  'queryCodeLocations',
  'readCodeHover',
  'readCodeSymbols',
  'searchWorkspaceText',
  'readCodeTarget',
  'cancelCodeIntelligenceRequest',
  'refreshProviderUsage',
])

const WORKSPACE_DEACTIVATE_TIMEOUT_MS = 5_000

const MAX_REMOTE_SESSION_SIGNATURES = 256

type SkillReadOwner =
  | { kind: 'local' }
  | { kind: 'remote'; hostId: string; connectionEpoch?: number; abort: AbortController }

// A cancelled reader must release its pin without cancelling another caller's shared wait.
function waitForPeer<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T | false> {
  if (!signal) return pending
  if (signal.aborted) return Promise.resolve(false)
  const cancelled = Promise.withResolvers<false>()
  const cancel = () => cancelled.resolve(false)
  signal.addEventListener('abort', cancel, { once: true })
  return Promise.race([pending, cancelled.promise]).finally(() =>
    signal.removeEventListener('abort', cancel),
  )
}

function remoteSessionMetadataSignature(session: ConversationPatch['session']): string {
  return JSON.stringify([
    session.activity.state,
    session.activity.agentId ?? null,
    session.activity.attemptCount ?? null,
    session.status,
    session.title,
    session.titleSource,
    session.titlePlaceholderKind ?? null,
    session.hasUnread,
    session.worktree?.id ?? null,
    session.worktree?.status ?? null,
    session.worktree?.branchName ?? null,
    session.worktree?.baseRef ?? null,
    session.worktree?.canonicalPath ?? null,
    session.worktree?.mergedCommitOid ?? null,
    session.worktree?.mergedAt ?? null,
    Boolean(session.autoApproveReadOnlyDelegations),
    session.autoApproveWriteGrants ?? null,
    Boolean(session.delegationLimitDisabled),
  ])
}

export interface RemoteClientController {
  activateHost(hostId: string | null): Promise<boolean>
  disconnectHost(hostId: string): void
  disconnectAll(): void
}

export interface TransportStatusSnapshot {
  readonly hostId: string
  readonly connectionState: RemoteHostConnectionState
  readonly autoReconnecting?: boolean | undefined
  readonly failureReason?: RemoteRelayErrorCode | undefined
  readonly latencyMs?: number | undefined
  readonly relayControlError?: RelayControlError | null | undefined
  readonly configRevision?: number | undefined
}

export interface RemoteHostDirectory {
  readonly store: {
    ensureSecretsUnlocked(): boolean
    getSnapshot(): {
      readonly relayUrl?: string | undefined
      readonly relayToken?: string | undefined
      readonly identity: ClientIdentityInput
      readonly addedHosts: readonly RemoteAddedHost[]
    }
  }
  attachClientController(controller: RemoteClientController | undefined): void
  getConfigRevision(): number
  setActiveWorkspaceHostId(
    hostId: string | null,
    options?: { readonly suppressEmit?: boolean | undefined },
  ): void
  setTransportStatus(
    next: TransportStatusSnapshot | undefined,
    options?: { readonly suppressEmit?: boolean | undefined },
  ): void
}

export interface ActiveHostRouterOptions {
  readonly hostService: RemoteHostDirectory
  readonly localWorkspace?: WorkspaceRpcClient | undefined
  readonly authMode?: RelayAuthMode | undefined
  readonly createAeadChannel?: RemoteClientTransportOptions['createAeadChannel']
  readonly webSocketFactory?: RelayWebSocketFactory | undefined
  readonly uploadLocalImageFiles?:
    | ((
        transport: RemoteClientTransport,
        sessionId: string,
        paths: readonly string[],
        isEpochAlive: () => boolean,
        onSealed: (id: string) => void,
        onReleased: (id: string) => void,
        signal?: AbortSignal,
      ) => Promise<RpcResult<ConversationImage[]>>)
    | undefined

  readonly onWorkspaceSwitched?: (() => void) | undefined
  readonly onInterestsResyncNeeded?: (() => void) | undefined
  readonly onRemoteMediaInvalidated?: (() => void) | undefined
  readonly recordDiagnostic?: ((event: DiagnosticEvent) => void) | undefined
}

/** The pool owns peer connections. Only the focused workspace owns transcript and media state. */
export class ActiveHostRouter implements RemoteClientController {
  protected readonly localWorkspace: WorkspaceRpcClient | undefined
  private readonly options: ActiveHostRouterOptions
  private readonly interests = new RemoteInterestPropagator(() => {
    const entry = this.activeEntry
    if (this.disposed || !entry) return undefined
    const workspaceEpoch = this.workspaceActivationEpoch
    const connectionEpoch = entry.connectionEpoch
    return {
      transport: entry.transport,
      waitForBarrier: entry.pendingDeactivation
        ? async () => {
            await entry.pendingDeactivation
            return this.isCurrentWorkspace(entry, workspaceEpoch, connectionEpoch)
          }
        : undefined,
      epoch: this.getRemoteInterestSyncEpoch(),
      signal: this.workspaceAbortController.signal,
    }
  })
  private readonly hostService: RemoteHostDirectory
  private readonly onInterestsResyncNeeded: (() => void) | undefined
  private readonly onRemoteMediaInvalidated: (() => void) | undefined
  private readonly recordDiagnostic: ((event: DiagnosticEvent) => void) | undefined

  private readonly transports = new Map<string, HostTransportEntry>()
  private readonly failedDeactivations = new WeakSet<HostTransportEntry>()
  private nextConnectionEpoch = 0

  private get activeEntry(): HostTransportEntry | undefined {
    return this.activeHostId ? this.transports.get(this.activeHostId) : undefined
  }

  private get activeTransport(): RemoteClientTransport | undefined {
    return this.activeEntry?.transport
  }

  private get transportConnectionEpoch(): number {
    return this.activeEntry?.connectionEpoch ?? 0
  }

  private activeHostId: string | null = null
  private activationEpoch = 0
  /** Monotonic epoch incremented ONLY on actual active-workspace host switches (never on sidebar preview connects). */
  private workspaceActivationEpoch = 0
  private workspaceAbortController = new AbortController()
  private readonly conversationListeners = new Set<
    (patch: ConversationPatch, progress: boolean) => void
  >()
  private readonly catalogPushListeners = new Set<(event: SessionCatalogPushEvent) => void>()
  private readonly remoteHostCatalogListeners = new Set<(event: RemoteHostCatalogEvent) => void>()
  private readonly emittedRemoteSessionSignatures = new Map<string, string>()
  private readonly remoteImageSessions = new Map<string, RemoteImageSession>()
  private readonly skillReads = new Map<string, SkillReadOwner>()
  private readonly activeRemotePreviewAborts = new Map<string, AbortController>()
  private readonly codeListeners = new Set<(event: CodeIntelligenceChanged) => void>()
  private readonly unsubscribeCode: (() => void) | undefined
  private readonly runtimePreparationInvalidatedListeners = new Set<
    (event: RuntimePreparationInvalidatedEvent) => void
  >()
  private remoteReadinessInvalidationTimer: ReturnType<typeof setTimeout> | undefined
  private pendingRemoteReadinessAgent:
    | RuntimePreparationInvalidatedEvent['agentId']
    | 'all'
    | undefined
  private pendingLocalReadinessInvalidation = false
  private readonly unsubscribeLocalConversation: () => void
  private readonly unsubscribeLocalCatalogPush: () => void
  private readonly unsubscribeLocalRuntimePreparationInvalidated: () => void
  private disposed = false

  constructor(options: ActiveHostRouterOptions) {
    this.options = options
    this.localWorkspace = options.localWorkspace
    this.hostService = options.hostService
    this.onInterestsResyncNeeded = options.onInterestsResyncNeeded
    this.onRemoteMediaInvalidated = options.onRemoteMediaInvalidated
    this.recordDiagnostic = options.recordDiagnostic
    this.hostService.attachClientController(this)

    this.unsubscribeLocalConversation =
      this.localWorkspace?.subscribeConversation((patch, progress) => {
        if (this.activeHostId !== null) return
        for (const listener of this.conversationListeners) listener(patch, progress)
      }) ?? (() => undefined)
    const rawCatalogUnsub = this.localWorkspace?.subscribeSessionCatalogPush?.((event) => {
      // Local sidebar catalog stays live even while a remote workspace is open.
      for (const listener of this.catalogPushListeners) listener(event)
    })
    this.unsubscribeLocalCatalogPush =
      typeof rawCatalogUnsub === 'function' ? rawCatalogUnsub : () => undefined
    const rawCodeUnsub = this.localWorkspace?.subscribeCodeIntelligenceChanged?.((event) => {
      if (this.activeHostId === null) for (const listener of this.codeListeners) listener(event)
    })
    this.unsubscribeCode = typeof rawCodeUnsub === 'function' ? rawCodeUnsub : undefined
    const rawPrepUnsub = this.localWorkspace?.subscribeRuntimePreparationInvalidated?.((event) => {
      if (this.activeHostId !== null) {
        this.pendingLocalReadinessInvalidation = true
        return
      }
      for (const listener of this.runtimePreparationInvalidatedListeners) listener(event)
    })
    this.unsubscribeLocalRuntimePreparationInvalidated =
      typeof rawPrepUnsub === 'function' ? rawPrepUnsub : () => undefined
  }

  getWorkspaceTarget(): WorkspaceTarget {
    if (this.activeHostId)
      return { kind: 'remote', hostId: this.activeHostId, hostKey: 'remote:' + this.activeHostId }
    return this.localWorkspace ? { kind: 'local', hostKey: 'local' } : { kind: 'none' }
  }

  getActiveHostId(): string | null {
    return this.activeHostId
  }

  isRemoteActive(): boolean {
    return this.activeHostId !== null
  }

  /** Includes live standby peers while the workspace is local or idle. */
  hasActiveTransport(): boolean {
    return this.transports.size > 0
  }

  pokeReconnect(): void {
    if (this.disposed) return
    for (const { transport } of this.transports.values()) {
      const state = transport.getState()
      if (state !== 'connected' && state !== 'error' && state !== 'disconnected')
        transport.pokeReconnect()
    }
  }

  getWorkspaceActivationEpoch(): number {
    return this.workspaceActivationEpoch
  }

  getRemoteInterestSyncEpoch(): string | undefined {
    if (this.activeHostId === null || this.activeTransport?.getState() !== 'connected') {
      return undefined
    }
    return `${this.activeHostId}:${this.workspaceActivationEpoch}:${this.transportConnectionEpoch}`
  }

  async readRemoteProjectImageChunk(
    expectedHostId: string,
    expectedSyncEpoch: string,
    input: RemoteProjectImageChunkInput,
    signal?: AbortSignal,
  ): Promise<RpcResult<RemoteProjectImageChunkResult>> {
    if (
      this.disposed ||
      this.activeHostId !== expectedHostId ||
      this.getRemoteInterestSyncEpoch() !== expectedSyncEpoch ||
      !this.activeTransport
    ) {
      return connectionUnavailable('Remote host connection changed.')
    }
    const workspaceSignal = this.workspaceAbortController.signal
    const raw = await this.withWorkspace(this.activeTransport, (transport) =>
      transport.call(
        'project-image.chunk.request',
        { input },
        undefined,
        signal ? AbortSignal.any([signal, workspaceSignal]) : workspaceSignal,
      ),
    )
    if (!raw.ok) return raw
    if (this.getRemoteInterestSyncEpoch() !== expectedSyncEpoch) return superseded()
    return raw
  }

  subscribeRemoteHostCatalog(listener: (event: RemoteHostCatalogEvent) => void): () => void {
    this.remoteHostCatalogListeners.add(listener)
    return () => {
      this.remoteHostCatalogListeners.delete(listener)
    }
  }

  disconnectHost(hostId: string): void {
    if (this.disposed) return
    const entry = this.transports.get(hostId)
    const active = this.activeHostId === hostId
    if (active) {
      this.activationEpoch++
      this.workspaceActivationEpoch++
      this.activeHostId = null
      this.options.onWorkspaceSwitched?.()
      this.hostService.setActiveWorkspaceHostId(null, { suppressEmit: Boolean(entry) })
    }
    if (entry) this.disposeTransport(entry)
    if (active) {
      this.resetWorkspaceClientState()
      this.flushLocalWorkspaceReactivation()
    }
  }

  disconnectAll(): void {
    if (this.disposed) return
    this.activationEpoch++
    const wasRemote = this.activeHostId !== null
    if (wasRemote) this.workspaceActivationEpoch++
    this.activeHostId = null
    if (wasRemote) this.options.onWorkspaceSwitched?.()
    this.disposeAllTransports()
    this.hostService.setActiveWorkspaceHostId(null, { suppressEmit: true })
    this.hostService.setTransportStatus(undefined)
    this.resetWorkspaceClientState()
    if (wasRemote) this.flushLocalWorkspaceReactivation()
  }

  async activateHost(hostId: string | null): Promise<boolean> {
    if (this.disposed) return false
    const epoch = ++this.activationEpoch
    const ensured = hostId === null ? undefined : this.ensureHostConnected(hostId, true)
    if (ensured && !ensured.ok) {
      // A Web activation for a missing pairing must not leave the previous workspace usable.
      if (ensured.error.code === 'VALIDATION' && !this.localWorkspace && this.activeHostId) {
        this.disconnectHost(this.activeHostId)
      }
      return false
    }
    if (epoch !== this.activationEpoch || this.disposed) return false
    const previousActiveHostId = this.activeHostId
    this.switchWorkspace(hostId)
    if (!ensured) return true
    let entry = ensured.value
    if (entry.pendingDeactivation) {
      await entry.pendingDeactivation
      if (epoch !== this.activationEpoch || this.disposed || this.activeHostId !== hostId)
        return false
      if (this.transports.get(entry.hostId) !== entry) {
        // A sidebar request may already have replaced the dirty socket.
        const replacement = this.ensureHostConnected(entry.hostId, true)
        if (!replacement.ok) {
          this.hostService.setTransportStatus({
            hostId: entry.hostId,
            connectionState: 'disconnected',
          })
          return false
        }
        entry = replacement.value
      }
    }
    if (this.activeEntry !== entry) return false
    if (entry.transport.getState() !== 'connected') {
      const ready = await waitForConnection(entry)
      if (
        !ready &&
        epoch === this.activationEpoch &&
        !this.disposed &&
        this.activeEntry === entry &&
        this.activeHostId === hostId &&
        (previousActiveHostId !== null || this.localWorkspace)
      ) {
        // The previous peer may have been removed while the new connection was pending.
        const previous =
          previousActiveHostId && this.transports.has(previousActiveHostId)
            ? previousActiveHostId
            : null
        this.switchWorkspace(previous)
        if (previous !== null) this.onInterestsResyncNeeded?.()
      }
      return (
        ready &&
        epoch === this.activationEpoch &&
        !this.disposed &&
        this.activeEntry === entry &&
        entry.transport.getState() === 'connected'
      )
    }
    const pending = entry.pendingStandbyReadinessInvalidation
    if (pending !== undefined) {
      entry.pendingStandbyReadinessInvalidation = undefined
      this.scheduleRemoteReadinessInvalidation(
        entry.transport,
        entry.hostId,
        pending === 'all' ? {} : { agentId: pending },
      )
    }
    this.onInterestsResyncNeeded?.()
    return true
  }

  private switchWorkspace(hostId: string | null): void {
    if (this.activeHostId === hostId) return
    const previous = this.activeEntry
    this.resetWorkspaceClientState()
    this.workspaceActivationEpoch++
    this.activeHostId = hostId
    if (previous) this.deactivateWorkspace(previous)
    this.options.onWorkspaceSwitched?.()
    this.hostService.setActiveWorkspaceHostId(hostId)
    if (hostId === null) this.flushLocalWorkspaceReactivation()
  }

  private deactivateWorkspace(entry: HostTransportEntry): void {
    if (entry.pendingDeactivation || entry.transport.getState() !== 'connected') return
    const connectionEpoch = entry.connectionEpoch
    const pending = entry.transport
      .call('workspace.deactivate.request', undefined, WORKSPACE_DEACTIVATE_TIMEOUT_MS)
      .then(
        (result) => result.ok,
        () => false,
      )
      .then((ok) => {
        if (entry.pendingDeactivation !== pending) return undefined
        entry.pendingDeactivation = undefined
        if (
          !ok &&
          this.transports.get(entry.hostId) === entry &&
          entry.connectionEpoch === connectionEpoch &&
          entry.transport.getState() === 'connected'
        ) {
          this.failedDeactivations.add(entry)
          this.disposeTransport(entry, this.activeEntry === entry)
        }
        return undefined
      })
    entry.pendingDeactivation = pending
  }

  readRemoteHostCatalog(hostId: string): Promise<RpcResult<RemoteHostCatalogSnapshot>> {
    return this.withHost(
      hostId,
      (transport, isCurrent) => this.readCatalogPages(transport, isCurrent),
      true,
    )
  }

  private async readCatalogPages(
    expectedTransport: RemoteClientTransport,
    isStillCurrent: () => boolean,
  ): Promise<RpcResult<RemoteHostCatalogSnapshot>> {
    const target = expectedTransport.host
    const [projectsRes, prepRes] = await Promise.all([
      expectedTransport.call('project-catalog.get.request'),
      expectedTransport.call('runtime-preparation.get.request', { input: {} }),
    ])
    if (!isStillCurrent()) return superseded()
    if (!projectsRes.ok) return projectsRes
    const readyAgents = prepRes.ok
      ? prepRes.value.agents
          .filter((a) => a.enabled !== false && !isConfirmedHardRuntimeFailure(a))
          .map((a) => a.agentId)
      : undefined

    const projects = projectsRes.value.projects.slice(0, 64)
    const MAX_TOTAL_SESSIONS = 256
    const MAX_TOTAL_GROUPS = 256
    const INITIAL_GROUP_PAGES_PER_PROJECT = 4
    const INITIAL_PINNED_PAGES_PER_PROJECT = 3
    const INITIAL_SCOPE_PAGES = 8

    type ProjectReadStage = {
      projectId: string
      groupRevision: number | undefined
      catalogRevision: number | undefined
      groups: SessionGroup[]
      pinnedSessions: CollaborationSession[]
      bodySessions: CollaborationSession[]
      nextGroupCursor: SessionGroupPageCursor | undefined
      nextSessionCursors: SessionPageCursor[]
      unloadedScopes: Array<{ projectId: string; scope: SessionPageScope }>
    }

    let totalGroupsCount = 0
    let totalSessionsCount = 0

    const readProjectGroupsAndPinned = async (
      projectId: string,
      maxGroupSlots: number,
      maxPinnedSlots: number,
    ): Promise<ProjectReadStage | 'skew' | RpcResult<never>> => {
      const stage: ProjectReadStage = {
        projectId,
        groupRevision: undefined,
        catalogRevision: undefined,
        groups: [],
        pinnedSessions: [],
        bodySessions: [],
        nextGroupCursor: undefined,
        nextSessionCursors: [],
        unloadedScopes: [],
      }
      const seenGroups = new Set<string>()
      let groupCursor: SessionGroupPage['nextCursor']
      let lastGroupKey: string | undefined
      for (let gPage = 0; gPage < INITIAL_GROUP_PAGES_PER_PROJECT; gPage += 1) {
        if (stage.groups.length >= maxGroupSlots) break
        if (!isStillCurrent()) return superseded()
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded per-project group cursor pagination.
        const groupsRes = await expectedTransport.call('session-groups.get.request', {
          input: groupCursor ? { projectId, cursor: groupCursor } : { projectId },
        })
        if (!isStillCurrent()) return superseded()
        if (!groupsRes.ok) {
          if (groupsRes.error.code === 'CONFLICT') return 'skew'
          return groupsRes
        }
        if (groupsRes.value.projectId !== projectId) {
          return invalidResponse('Invalid remote session groups page.')
        }
        if (stage.groupRevision !== undefined && groupsRes.value.revision !== stage.groupRevision) {
          return 'skew'
        }
        stage.groupRevision = groupsRes.value.revision
        let stoppedAtSlotCap = false
        for (const g of groupsRes.value.groups) {
          if (stage.groups.length >= maxGroupSlots) {
            stoppedAtSlotCap = true
            break
          }
          if (!seenGroups.has(g.id)) {
            seenGroups.add(g.id)
            stage.groups.push(g)
          }
        }
        if (stoppedAtSlotCap) {
          const lastGroup = stage.groups[stage.groups.length - 1]
          if (lastGroup) {
            stage.nextGroupCursor = {
              projectId,
              revision: stage.groupRevision,
              direction: 'older',
              position: lastGroup.position,
              id: lastGroup.id,
            }
          }
          break
        }
        const nextGroupCursor = groupsRes.value.nextCursor
        const nextGroupKey = nextGroupCursor ? JSON.stringify(nextGroupCursor) : undefined
        if (!nextGroupCursor || nextGroupKey === lastGroupKey) break
        if (stage.groups.length >= maxGroupSlots || gPage === INITIAL_GROUP_PAGES_PER_PROJECT - 1) {
          stage.nextGroupCursor = nextGroupCursor
          break
        }
        groupCursor = nextGroupCursor
        lastGroupKey = nextGroupKey
      }

      if (maxPinnedSlots <= 0) {
        stage.unloadedScopes.push({ projectId, scope: { kind: 'pinned' } })
        return stage
      }

      const seenPinned = new Set<string>()
      const pinnedScope: SessionPageScope = { kind: 'pinned' }
      let pinnedCursor: SessionPage['nextCursor']
      let lastPinnedKey: string | undefined
      for (let page = 0; page < INITIAL_PINNED_PAGES_PER_PROJECT; page += 1) {
        if (stage.pinnedSessions.length >= maxPinnedSlots) break
        if (!isStillCurrent()) return superseded()
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded pinned session cursor read.
        const res = await expectedTransport.call('session-page.get.request', {
          input: pinnedCursor
            ? { projectId, scope: pinnedScope, cursor: pinnedCursor }
            : { projectId, scope: pinnedScope },
        })
        if (!isStillCurrent()) return superseded()
        if (!res.ok) {
          if (res.error.code === 'CONFLICT') return 'skew'
          return res
        }

        if (res.value.projectId !== projectId || !samePageScope(res.value.scope, pinnedScope)) {
          return invalidResponse('Invalid remote session page.')
        }
        if (
          (stage.groupRevision !== undefined && res.value.groupRevision !== stage.groupRevision) ||
          (stage.catalogRevision !== undefined && res.value.revision !== stage.catalogRevision)
        ) {
          return 'skew'
        }
        stage.groupRevision = res.value.groupRevision
        stage.catalogRevision = res.value.revision
        let stoppedMidPage = false
        for (const item of res.value.sessions) {
          if (stage.pinnedSessions.length >= maxPinnedSlots) {
            stoppedMidPage = true
            break
          }
          if (!seenPinned.has(item.id)) {
            seenPinned.add(item.id)
            stage.pinnedSessions.push(item)
          }
        }
        if (stoppedMidPage) {
          stage.unloadedScopes.push({ projectId, scope: pinnedScope })
          break
        }
        const nextCursor = res.value.nextCursor
        const nextKey = nextCursor ? JSON.stringify(nextCursor) : undefined
        if (!nextCursor || nextKey === lastPinnedKey) break
        if (
          stage.pinnedSessions.length >= maxPinnedSlots ||
          page === INITIAL_PINNED_PAGES_PER_PROJECT - 1
        ) {
          stage.nextSessionCursors.push(nextCursor)
          break
        }
        pinnedCursor = nextCursor
        lastPinnedKey = nextKey
      }
      return stage
    }

    const readProjectBodyScopes = async (
      stage: ProjectReadStage,
      maxBodySlots: number,
    ): Promise<'ok' | 'skew' | RpcResult<never>> => {
      const scopes: SessionPageScope[] = [
        ...stage.groups.map((g): SessionPageScope => ({ kind: 'group', groupId: g.id })),
        { kind: 'ungrouped' },
      ]
      const seenIds = new Set(stage.pinnedSessions.map((s) => s.id))

      for (const scope of scopes) {
        if (stage.bodySessions.length >= maxBodySlots) {
          stage.unloadedScopes.push({ projectId: stage.projectId, scope })
          continue
        }
        let pageCursor: SessionPage['nextCursor']
        let lastKey: string | undefined
        for (let page = 0; page < INITIAL_SCOPE_PAGES; page += 1) {
          if (stage.bodySessions.length >= maxBodySlots) {
            if (pageCursor) stage.nextSessionCursors.push(pageCursor)
            else stage.unloadedScopes.push({ projectId: stage.projectId, scope })
            break
          }
          if (!isStillCurrent()) return superseded()
          // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded per-scope cursor read.
          const res = await expectedTransport.call('session-page.get.request', {
            input: pageCursor
              ? { projectId: stage.projectId, scope, cursor: pageCursor }
              : { projectId: stage.projectId, scope },
          })
          if (!isStillCurrent()) return superseded()
          if (!res.ok) {
            if (res.error.code === 'CONFLICT') return 'skew'
            return res
          }

          if (res.value.projectId !== stage.projectId || !samePageScope(res.value.scope, scope)) {
            return invalidResponse('Invalid remote session page.')
          }
          if (
            (stage.groupRevision !== undefined &&
              res.value.groupRevision !== stage.groupRevision) ||
            (stage.catalogRevision !== undefined && res.value.revision !== stage.catalogRevision)
          ) {
            return 'skew'
          }
          stage.groupRevision = res.value.groupRevision
          stage.catalogRevision = res.value.revision
          let stoppedMidPage = false
          for (const item of res.value.sessions) {
            if (stage.bodySessions.length >= maxBodySlots) {
              stoppedMidPage = true
              break
            }
            if (!seenIds.has(item.id)) {
              seenIds.add(item.id)
              stage.bodySessions.push(item)
            }
          }
          if (stoppedMidPage) {
            if (pageCursor) stage.nextSessionCursors.push(pageCursor)
            else stage.unloadedScopes.push({ projectId: stage.projectId, scope })
            break
          }
          const nextCursor = res.value.nextCursor
          const nextKey = nextCursor ? JSON.stringify(nextCursor) : undefined
          if (!nextCursor || nextKey === lastKey) break
          if (stage.bodySessions.length >= maxBodySlots || page === INITIAL_SCOPE_PAGES - 1) {
            stage.nextSessionCursors.push(nextCursor)
            break
          }
          pageCursor = nextCursor
          lastKey = nextKey
        }
      }
      return 'ok'
    }

    // Host Utility's NavigationReadBarrier admits only one group/session page at a time.
    const stages: ProjectReadStage[] = []
    for (const project of projects) {
      let stageResult: ProjectReadStage | 'skew' | RpcResult<never> = 'skew'
      for (let attempt = 0; attempt < 2; attempt += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded 2-attempt consistent Stage 1 read.
        stageResult = await readProjectGroupsAndPinned(
          project.id,
          Math.max(0, MAX_TOTAL_GROUPS - totalGroupsCount),
          Math.max(0, MAX_TOTAL_SESSIONS - totalSessionsCount),
        )
        if (stageResult !== 'skew') break
      }
      if (stageResult === 'skew') return skewConflict()
      if ('ok' in stageResult) return stageResult
      totalGroupsCount += stageResult.groups.length
      totalSessionsCount += stageResult.pinnedSessions.length
      stages.push(stageResult)
    }

    for (let idx = 0; idx < stages.length; idx += 1) {
      let stage = stages[idx]!
      const remainingBodySlots = Math.max(0, MAX_TOTAL_SESSIONS - totalSessionsCount)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential bounded Stage 2 read per project.
      const bodyOutcome = await readProjectBodyScopes(stage, remainingBodySlots)
      if (typeof bodyOutcome === 'object') return bodyOutcome
      if (bodyOutcome === 'skew') {
        totalGroupsCount -= stage.groups.length
        totalSessionsCount -= stage.pinnedSessions.length
        // Bounded atomic re-read of this project so groups, pinned, and body share one exact revision.
        // oxlint-disable-next-line eslint/no-await-in-loop -- Single atomic retry on mid-project revision skew.
        const retriedStage = await readProjectGroupsAndPinned(
          stage.projectId,
          Math.max(0, MAX_TOTAL_GROUPS - totalGroupsCount),
          Math.max(0, MAX_TOTAL_SESSIONS - totalSessionsCount),
        )
        if (retriedStage === 'skew') return skewConflict()
        if ('ok' in retriedStage) return retriedStage
        totalGroupsCount += retriedStage.groups.length
        totalSessionsCount += retriedStage.pinnedSessions.length
        // oxlint-disable-next-line eslint/no-await-in-loop -- Single atomic retry body read.
        const retriedBody = await readProjectBodyScopes(
          retriedStage,
          Math.max(0, MAX_TOTAL_SESSIONS - totalSessionsCount),
        )
        if (retriedBody === 'skew') return skewConflict()
        if (typeof retriedBody === 'object') return retriedBody
        stage = retriedStage
        stages[idx] = retriedStage
      }
      totalSessionsCount += stage.bodySessions.length
    }

    const sessions: CollaborationSession[] = []
    const groups: SessionGroup[] = []
    const groupRevisions: Record<string, number> = {}
    const nextSessionCursors: SessionPageCursor[] = []
    const unloadedSessionScopes: Array<{ projectId: string; scope: SessionPageScope }> = []
    const nextGroupCursors: SessionGroupPageCursor[] = []
    const seenSessionIds = new Set<string>()
    const seenGroupIds = new Set<string>()

    for (const stage of stages) {
      if (stage.groupRevision !== undefined) {
        groupRevisions[stage.projectId] = stage.groupRevision
      }
      for (const g of stage.groups) {
        if (groups.length < MAX_TOTAL_GROUPS && !seenGroupIds.has(g.id)) {
          seenGroupIds.add(g.id)
          groups.push(g)
        }
      }
      for (const s of [...stage.pinnedSessions, ...stage.bodySessions]) {
        if (sessions.length < MAX_TOTAL_SESSIONS && !seenSessionIds.has(s.id)) {
          seenSessionIds.add(s.id)
          sessions.push(s)
        }
      }
      if (stage.nextGroupCursor && nextGroupCursors.length < 64) {
        nextGroupCursors.push(stage.nextGroupCursor)
      }
      for (const c of stage.nextSessionCursors) {
        if (nextSessionCursors.length < 256) nextSessionCursors.push(c)
      }
      for (const u of stage.unloadedScopes) {
        if (unloadedSessionScopes.length < 256) unloadedSessionScopes.push(u)
      }
    }

    if (!isStillCurrent()) return superseded()

    return {
      ok: true,
      value: {
        hostId: target.hostId,
        hostName: target.name,
        hostPlatform: target.platform,
        connectionState: expectedTransport.getState(),
        projects,
        sessions,
        groups,
        groupRevisions,
        ...(nextSessionCursors.length > 0 ? { nextSessionCursors } : {}),
        ...(unloadedSessionScopes.length > 0 ? { unloadedSessionScopes } : {}),
        ...(nextGroupCursors.length > 0 ? { nextGroupCursors } : {}),
        ...(readyAgents ? { readyAgents } : {}),
      },
    }
  }

  private async callRemoteRuntimePreparation(
    transport: RemoteClientTransport,
    forwardedInput?: Parameters<WorkspaceRpcClient['getRuntimePreparation']>[0],
  ): ReturnType<WorkspaceRpcClient['getRuntimePreparation']> {
    return transport.call(
      'runtime-preparation.get.request',
      forwardedInput ? { input: forwardedInput } : undefined,
    )
  }

  private ensureHostConnected(hostId: string, retryHalted = false): RpcResult<HostTransportEntry> {
    if (this.disposed) return connectionUnavailable('Router disposed.')
    if (!this.hostService.store.ensureSecretsUnlocked())
      return connectionUnavailable('Remote credentials could not be unlocked.')
    const snap = this.hostService.store.getSnapshot()
    const target = snap.addedHosts.find((host) => host.hostId === hostId)
    if (!target)
      return { ok: false, error: { code: 'VALIDATION', message: 'Remote device not found.' } }
    if (!snap.relayUrl) return connectionUnavailable('Relay server is not configured.')

    let entry = this.transports.get(hostId)
    if (entry && !this.isTransportReusable(entry.transport)) {
      if (!retryHalted) return connectionUnavailable(undefined, entry.transport.failureReason)
      this.disposeTransport(entry, true)
      entry = undefined
    }
    if (!entry) {
      if (this.transports.size >= MAX_CONCURRENT_REMOTE_TRANSPORTS) {
        const oldest = oldestIdleStandby(this.transports.values(), this.activeHostId)
        if (!oldest) return unavailable('Too many concurrent remote host connections.')
        // Publish the replacement and eviction in one directory snapshot.
        this.disposeTransport(oldest, true)
      }
      entry = this.openTransport(target, snap.relayUrl, snap.relayToken, snap.identity)
    }
    entry.lastUsedAt = performance.now()
    const state = entry.transport.getState()
    if (retryHalted && (state === 'offline' || state === 'reconnecting'))
      entry.transport.pokeReconnect()
    return { ok: true, value: entry }
  }

  /** Pin a peer through the entire operation, including all pages and consistency retries. */
  private async withHost<T>(
    hostId: string,
    read: (transport: RemoteClientTransport, isCurrent: () => boolean) => Promise<RpcResult<T>>,
    retryHalted = false,
    signal?: AbortSignal,
  ): Promise<RpcResult<T>> {
    const ensured = this.ensureHostConnected(hostId, retryHalted)
    if (!ensured.ok) return ensured
    let entry = ensured.value
    if (entry.pendingDeactivation) {
      entry.inFlightCount++
      try {
        await waitForPeer(entry.pendingDeactivation, signal)
        if (signal?.aborted) return superseded()
      } finally {
        entry.inFlightCount--
      }
      if (this.transports.get(hostId) !== entry) {
        // Never reopen a peer removed by an explicit disconnect or relay reset.
        if (!this.failedDeactivations.has(entry)) return superseded()
        const reacquired = this.ensureHostConnected(hostId, true)
        if (!reacquired.ok) return reacquired
        entry = reacquired.value
      }
    }
    entry.inFlightCount++
    try {
      if (signal?.aborted) return superseded()
      if (
        entry.transport.getState() !== 'connected' &&
        !(await waitForPeer(waitForConnection(entry), signal))
      ) {
        if (signal?.aborted) return superseded()
        return connectionUnavailable(undefined, entry.transport.failureReason)
      }
      const epoch = entry.connectionEpoch
      const isCurrent = () =>
        !this.disposed &&
        this.transports.get(hostId) === entry &&
        entry.connectionEpoch === epoch &&
        entry.transport.getState() === 'connected' &&
        this.hostService.store.getSnapshot().addedHosts.some((host) => host.hostId === hostId)
      if (!isCurrent()) return superseded()
      const result = await read(entry.transport, isCurrent)
      if (result.ok && !isCurrent()) return superseded()
      return result
    } finally {
      entry.inFlightCount--
      entry.lastUsedAt = performance.now()
    }
  }

  private callRemoteHostMethod(
    hostId: string,
    rpc: RemoteAllowedRpcMethod,
    payload?: Record<string, unknown>,
  ): Promise<RpcResult<unknown>> {
    return this.withHost(hostId, (transport) => transport.call(rpc, payload))
  }

  private async readSkill(
    input: unknown,
    rpc: RemoteAllowedRpcMethod,
    targetHostId?: string,
    local?: () => unknown,
  ): Promise<unknown> {
    const requestId =
      input && typeof input === 'object' && 'requestId' in input ? input.requestId : undefined
    if (
      typeof requestId !== 'string' ||
      requestId.length !== 36 ||
      this.skillReads.has(requestId)
    ) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid or duplicate Skill request ID.' },
      }
    }
    if (this.skillReads.size >= 64) return unavailable('Too many concurrent Skill reads.')
    const hostId = local ? null : (targetHostId ?? this.activeHostId)
    const owner: SkillReadOwner =
      hostId === null ? { kind: 'local' } : { kind: 'remote', hostId, abort: new AbortController() }
    this.skillReads.set(requestId, owner)
    try {
      if (owner.kind === 'local') return await local?.()
      const workspaceEpoch = this.workspaceActivationEpoch
      const signal = targetHostId
        ? owner.abort.signal
        : AbortSignal.any([owner.abort.signal, this.workspaceAbortController.signal])
      const send = async (transport: RemoteClientTransport) => {
        const entry = this.transports.get(owner.hostId)
        if (signal.aborted || !entry || entry.transport !== transport) return superseded()
        if (transport.getState() !== 'connected') {
          const ready = await waitForPeer(waitForConnection(entry), signal)
          if (
            owner.abort.signal.aborted ||
            this.transports.get(owner.hostId) !== entry ||
            (!targetHostId && workspaceEpoch !== this.workspaceActivationEpoch)
          )
            return superseded()
          if (signal.aborted || !ready || transport.getState() !== 'connected')
            return connectionUnavailable(undefined, transport.failureReason)
        }
        owner.connectionEpoch = entry.connectionEpoch
        return transport.call(rpc, { input }, undefined, signal)
      }
      return await (targetHostId
        ? this.withHost(targetHostId, send, false, signal)
        : this.withWorkspace(this.activeTransport, send, { signal, rejectStaleOk: true }))
    } finally {
      if (this.skillReads.get(requestId) === owner) this.skillReads.delete(requestId)
    }
  }

  private readRemoteRuntimePreparation(
    hostId: string,
    forwardedInput?: Parameters<WorkspaceRpcClient['getRuntimePreparation']>[0],
  ): ReturnType<WorkspaceRpcClient['getRuntimePreparation']> {
    return this.withHost(hostId, (transport) =>
      this.callRemoteRuntimePreparation(transport, forwardedInput),
    )
  }

  private isCurrentWorkspace(
    entry: HostTransportEntry,
    workspaceEpoch: number,
    connectionEpoch: number,
  ): boolean {
    return (
      !this.disposed &&
      this.activeEntry === entry &&
      workspaceEpoch === this.workspaceActivationEpoch &&
      connectionEpoch === entry.connectionEpoch &&
      this.isTransportReusable(entry.transport)
    )
  }

  private async withWorkspace<T>(
    transport: RemoteClientTransport | undefined,
    dispatch: (current: RemoteClientTransport) => Promise<RpcResult<T>>,
    options?: { readonly rejectStaleOk?: boolean; readonly signal?: AbortSignal },
  ): Promise<RpcResult<T>> {
    const entry = this.activeEntry
    if (!entry || entry.transport !== transport || this.disposed) return superseded()
    const workspaceEpoch = this.workspaceActivationEpoch
    const connectionEpoch = entry.connectionEpoch
    if (entry.pendingDeactivation) await waitForPeer(entry.pendingDeactivation, options?.signal)
    const current = () => this.isCurrentWorkspace(entry, workspaceEpoch, connectionEpoch)
    if (!current()) {
      return this.activeEntry === entry && this.workspaceActivationEpoch === workspaceEpoch
        ? connectionUnavailable(undefined, entry.transport.failureReason)
        : superseded()
    }
    if (options?.signal?.aborted) return superseded()
    entry.lastUsedAt = performance.now()
    entry.inFlightCount++
    try {
      const result = await dispatch(entry.transport)
      if (result.ok && options?.rejectStaleOk !== false && !current()) {
        if (options?.rejectStaleOk && workspaceEpoch !== this.workspaceActivationEpoch) {
          return {
            ok: false,
            error: { code: 'CONFLICT', message: 'Active workspace changed during the request.' },
          }
        }
        return superseded()
      }
      return result
    } finally {
      entry.inFlightCount--
    }
  }

  private async readRemoteSessionSettings(
    input: SessionSettingsInput,
  ): Promise<RpcResult<SessionSettingsEditorState>> {
    return this.withWorkspace(this.activeTransport, (transport) =>
      transport.call('session-settings.get.request', { input }),
    )
  }

  /**
   * Creates a narrow routed `WorkspaceRpcClient` proxy for workspace IPC handlers
   * (conversation, search, provider-usage, workspace diffs/files/sessions).
   * Permanently local modules receive `localWorkspace` directly and NEVER pass through this router.
   */
  createRoutedWorkspaceClient(): WorkspaceRpcClient {
    if (this.localWorkspace) return this.routeWorkspace(this.localWorkspace)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The proxy synthesizes workspace methods from the RPC map without a local implementation.
    return this.routeWorkspace({}) as WorkspaceRpcClient
  }

  protected routeWorkspace<T extends Partial<WorkspaceRpcClient>>(base: T): T {
    const noLocal = () => Promise.resolve(unavailable('Local workspace is unavailable.'))
    const methods = new Map<string, unknown>()
    const resolve = (target: T, prop: string, receiver: unknown): unknown => {
      if (prop === 'subscribeConversation') {
        return (listener: (patch: ConversationPatch, progress: boolean) => void) => {
          this.conversationListeners.add(listener)
          return () => {
            this.conversationListeners.delete(listener)
          }
        }
      }
      if (prop === 'subscribeSessionCatalogPush') {
        return (listener: (event: SessionCatalogPushEvent) => void) => {
          this.catalogPushListeners.add(listener)
          return () => {
            this.catalogPushListeners.delete(listener)
          }
        }
      }
      if (prop === 'subscribeCodeIntelligenceChanged') {
        return (listener: (event: CodeIntelligenceChanged) => void) => {
          this.codeListeners.add(listener)
          return () => {
            this.codeListeners.delete(listener)
          }
        }
      }
      if (prop === 'subscribeRuntimePreparationInvalidated') {
        return (listener: (event: RuntimePreparationInvalidatedEvent) => void) => {
          this.runtimePreparationInvalidatedListeners.add(listener)
          return () => {
            this.runtimePreparationInvalidatedListeners.delete(listener)
          }
        }
      }

      const key = prop

      if (key === 'getRemoteTerminalCapabilities') {
        if (!this.localWorkspace && this.activeHostId === null) return noLocal
        if (this.activeHostId === null) {
          return async () => ({
            ok: true as const,
            value: {
              version: 1 as const,
              access: 'interactive' as const,
              canView: true,
              canControl: true,
              canRunSavedScripts: true,
            },
          })
        }
        const transport = this.activeTransport
        if (!transport) {
          return async (): Promise<RpcResult<never>> => connectionUnavailable()
        }
        return () =>
          this.withWorkspace(transport, () => transport.call('terminal.capabilities.request'))
      }

      if (key === 'getRuntimePreparation') {
        return async (
          input?: Parameters<WorkspaceRpcClient['getRuntimePreparation']>[0],
        ): ReturnType<WorkspaceRpcClient['getRuntimePreparation']> => {
          const targetHostKey = input?.targetHostKey
          if (targetHostKey !== undefined) {
            const {
              targetHostKey: _omittedTarget,
              expectedHostKey: _omittedExpected,
              ...rest
            } = input ?? {}
            const forwardedInput = Object.keys(rest).length > 0 ? rest : undefined
            if (targetHostKey === 'local') {
              return target.getRuntimePreparation?.(forwardedInput) ?? noLocal()
            }
            if (!REMOTE_TARGET_HOST_KEY_RE.test(targetHostKey)) {
              return {
                ok: false,
                error: { code: 'VALIDATION', message: 'Invalid runtime target host.' },
              }
            }
            const targetHostId = targetHostKey.slice('remote:'.length)
            return this.readRemoteRuntimePreparation(targetHostId, forwardedInput)
          }
          const expectedHostKey = input?.expectedHostKey
          const startHostKey = this.activeHostId === null ? 'local' : `remote:${this.activeHostId}`
          const startWorkspaceEpoch = this.workspaceActivationEpoch
          const startTransport = this.activeHostId === null ? undefined : this.activeTransport
          if (expectedHostKey !== undefined && expectedHostKey !== startHostKey) {
            return {
              ok: false,
              error: {
                code: 'CONFLICT',
                message: 'Active host changed before readiness read started.',
              },
            }
          }
          const { expectedHostKey: _omittedExpectedHostKey, ...rest } = input ?? {}
          const forwardedInput = Object.keys(rest).length > 0 ? rest : undefined
          let result: Awaited<ReturnType<WorkspaceRpcClient['getRuntimePreparation']>>
          if (this.activeHostId === null) {
            result = await (target.getRuntimePreparation?.(forwardedInput) ?? noLocal())
          } else {
            const transport = startTransport
            if (!transport) return connectionUnavailable()
            result = await this.withWorkspace(transport, () =>
              this.callRemoteRuntimePreparation(transport, forwardedInput),
            )
          }
          if (expectedHostKey !== undefined) {
            const endHostKey = this.activeHostId === null ? 'local' : `remote:${this.activeHostId}`
            const transportChanged =
              startHostKey !== 'local' && this.activeTransport !== startTransport
            if (
              endHostKey !== startHostKey ||
              this.workspaceActivationEpoch !== startWorkspaceEpoch ||
              transportChanged
            ) {
              return {
                ok: false,
                error: {
                  code: 'CONFLICT',
                  message: 'Active host changed during readiness read.',
                },
              }
            }
          }
          return result
        }
      }

      if (key === 'getSessionSettings' && this.activeHostId !== null) {
        return (input: SessionSettingsInput) => this.readRemoteSessionSettings(input)
      }

      if (key === 'readProjectFile' && this.activeHostId !== null) {
        return (input: ProjectFileReadInput) =>
          this.withWorkspace(this.activeTransport, () => this.callRemoteProjectFile(input))
      }

      if (key === 'readProjectImage' && this.activeHostId !== null) {
        return (input: ProjectImageReadInput) =>
          this.withWorkspace(this.activeTransport, () => this.callRemoteProjectImage(input))
      }

      // Local sidebar catalog queries ALWAYS run against local Utility unless an explicit
      // `targetHostKey` ('local' | 'remote:<hostId>') directs the call to a specific owning host.
      const mapped = Object.hasOwn(REMOTE_WORKSPACE_RPC_METHODS, key)
        ? REMOTE_WORKSPACE_RPC_METHODS[key]
        : undefined
      if (mapped) {
        const skill = key === 'readSkillDocument' || key === 'readUniversalSkillPreview'
        const callLocal = (args: unknown[]) => {
          const localFn: unknown = Reflect.get(target, prop, receiver)
          const call = (): unknown =>
            typeof localFn === 'function' ? Reflect.apply(localFn, target, args) : noLocal()
          return skill ? this.readSkill(args[0], mapped.rpc, undefined, call) : call()
        }
        const dispatchActive = (input: unknown) =>
          skill
            ? this.readSkill(input, mapped.rpc)
            : this.withWorkspace(
                this.activeTransport,
                (transport) =>
                  transport.call(
                    mapped.rpc,
                    mapped.wrapInput && input !== undefined ? { input } : undefined,
                    undefined,
                    WORKSPACE_TRANSIENT_RPC_KEYS.has(key)
                      ? this.workspaceAbortController.signal
                      : undefined,
                  ),
                {
                  rejectStaleOk:
                    WORKSPACE_TRANSIENT_RPC_KEYS.has(key) ||
                    !REMOTE_MUTATION_METHODS.has(mapped.rpc),
                },
              )
        return (...args: unknown[]) => {
          const [firstArg, ...restArgs] = args
          if (
            firstArg &&
            typeof firstArg === 'object' &&
            !Array.isArray(firstArg) &&
            'targetHostKey' in firstArg
          ) {
            const record: Record<string, unknown> = { ...firstArg }
            const targetHostKey = record.targetHostKey
            if (targetHostKey !== undefined) {
              delete record.targetHostKey
              if (targetHostKey === 'local') {
                if (
                  this.activeHostId !== null &&
                  !skill &&
                  !defaultsToLocal(key) &&
                  !SIDEBAR_TARGETABLE_RPC_KEYS.has(key)
                ) {
                  return Promise.resolve({
                    ok: false,
                    error: { code: 'CONFLICT', message: 'Active workspace is remote.' },
                  })
                }
                return callLocal([record, ...restArgs])
              }
              if (
                typeof targetHostKey === 'string' &&
                REMOTE_TARGET_HOST_KEY_RE.test(targetHostKey)
              ) {
                const targetHostId = targetHostKey.slice('remote:'.length)
                if (!SIDEBAR_TARGETABLE_RPC_KEYS.has(key)) {
                  if (this.activeHostId !== targetHostId) {
                    return Promise.resolve({
                      ok: false,
                      error: {
                        code: 'CONFLICT',
                        message: 'Active host changed before the request started.',
                      },
                    })
                  }
                  return dispatchActive(record)
                }
                if (skill) return this.readSkill(record, mapped.rpc, targetHostId)
                return this.callRemoteHostMethod(
                  targetHostId,
                  mapped.rpc,
                  mapped.wrapInput ? { input: record } : undefined,
                )
              }
              return Promise.resolve({
                ok: false,
                error: { code: 'VALIDATION', message: 'Invalid target host.' },
              })
            }
          }
          if (this.activeHostId === null || (this.localWorkspace && defaultsToLocal(key))) {
            return callLocal(args)
          }
          return dispatchActive(firstArg)
        }
      }

      if (key === 'cancelSkillDocument') {
        return (requestId: string) => {
          const owner = this.skillReads.get(requestId)
          if (owner?.kind === 'local')
            return this.localWorkspace?.cancelSkillDocument(requestId) ?? noLocal()
          const ready = { ok: true, value: { ready: true } } as const
          if (!owner || owner.abort.signal.aborted) return Promise.resolve(ready)
          owner.abort.abort()
          const entry = this.transports.get(owner.hostId)
          if (
            !entry ||
            owner.connectionEpoch === undefined ||
            entry.connectionEpoch !== owner.connectionEpoch
          )
            return Promise.resolve(ready)
          return entry.transport.call('skill-document.cancel.request', { input: { requestId } })
        }
      }

      if (this.activeHostId === null || (this.localWorkspace && defaultsToLocal(key))) {
        const localFn: unknown = Reflect.get(target, prop, receiver)
        return typeof localFn === 'function'
          ? localFn.bind(target)
          : !this.localWorkspace && key
            ? noLocal
            : localFn
      }

      // CRITICAL INVARIANT: remote disconnect/errors MUST NEVER restart local Utility or recover local organization.
      if (key === 'recoverSessionOrganization') {
        return async (): Promise<RpcResult<{ ready: true }>> => ({
          ok: true,
          value: { ready: true },
        })
      }

      // Owner release calls ALWAYS release on local Utility so closing/navigating windows while
      // viewing a remote session never leaks local draft/usage ownership.
      if (key === 'releaseConversationInputs' || key === 'releaseProviderUsageOwner') {
        if (!this.localWorkspace) return noLocal
        const val: unknown = Reflect.get(target, prop, receiver)
        return typeof val === 'function' ? val.bind(target) : val
      }

      if (UNSUPPORTED_REMOTELY_METHODS.has(key)) {
        this.recordDiagnostic?.({
          operation: 'ipc',
          phase: 'blocked',
          level: 'warn',
          code: 'PERMISSION_DENIED',
        })
        return async (): Promise<RpcResult<never>> => ({
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: 'This action is only available on the local computer.',
          },
        })
      }

      const transport = this.activeTransport
      if (!transport) return async () => connectionUnavailable()

      const workspaceEpoch = this.workspaceActivationEpoch
      const connectionEpoch = this.transportConnectionEpoch
      const dispatch = <Result>(operation: () => Promise<RpcResult<Result>>) =>
        this.workspaceActivationEpoch === workspaceEpoch &&
        this.transportConnectionEpoch === connectionEpoch
          ? this.withWorkspace(transport, operation)
          : Promise.resolve(superseded())

      if (key === 'getDefaultSessionSettingsEditorState') {
        return (requestedAgents?: RuntimeAgentId[]) =>
          dispatch(() =>
            transport.call('default-session-settings.get.request', {
              input: requestedAgents ? { requestedAgents } : {},
            }),
          )
      }

      if (key === 'setConversationInterests') {
        if (!this.localWorkspace)
          return (ids: string[], timeoutMs?: number) =>
            this.activeTransport === transport &&
            this.workspaceActivationEpoch === workspaceEpoch &&
            this.transportConnectionEpoch === connectionEpoch
              ? this.interests.setConversationInterests(ids, timeoutMs)
              : Promise.resolve(superseded())
        return (sessionIds: string[], timeoutMs?: number) =>
          dispatch(() =>
            transport.call(
              'conversation.interests.request',
              { input: { sessionIds } },
              timeoutMs,
              this.workspaceAbortController.signal,
            ),
          )
      }

      if (key === 'readConversationImage') {
        const signal = this.workspaceAbortController.signal
        return (input: Parameters<WorkspaceRpcClient['readConversationImage']>[0]) =>
          dispatch(() => transport.readConversationImage(input, signal))
      }

      if (key === 'chooseConversationImages') {
        const uploadLocalImageFiles = this.options.uploadLocalImageFiles
        if (!uploadLocalImageFiles) return noLocal
        return (sessionId: string, filePaths: string[]) =>
          dispatch(() => {
            const epoch = this.transportConnectionEpoch
            const wsEpoch = this.workspaceActivationEpoch
            const expectedHostId = this.activeHostId
            const signal = this.workspaceAbortController.signal
            const isEpochAlive = (): boolean =>
              !this.disposed &&
              expectedHostId !== null &&
              this.activeTransport === transport &&
              this.transportConnectionEpoch === epoch &&
              this.activeHostId === expectedHostId &&
              this.workspaceActivationEpoch === wsEpoch
            return uploadLocalImageFiles(
              transport,
              sessionId,
              filePaths,
              isEpochAlive,
              (imageId) => {
                if (isEpochAlive()) {
                  this.recordSealedRemoteImage(sessionId, imageId, transport, epoch, wsEpoch)
                }
              },
              (imageId) => {
                if (isEpochAlive()) this.deleteRemoteImageSession(`${sessionId}:${imageId}`)
              },
              signal,
            )
          })
      }

      if (key === 'writeConversationImage') {
        return (input: ImageWriteInput) =>
          dispatch(() => this.writeRemoteConversationImage(transport, input))
      }

      if (key === 'resolveCommentSource') {
        return (sessionId: string, commentId: string) =>
          dispatch(() =>
            transport.call('comment-source.resolve.request', {
              input: { sessionId, commentId },
            }),
          )
      }

      if (key === 'cancelSkillCatalog') {
        return (sessionId: string) =>
          dispatch(() => transport.call('skills.cancel.request', { input: { sessionId } }))
      }

      if (key === 'cancelProjectPreviewRead') {
        return (requestId: string) =>
          dispatch(() => {
            const controller = this.activeRemotePreviewAborts.get(requestId)
            if (controller) {
              this.activeRemotePreviewAborts.delete(requestId)
              controller.abort()
            }
            return transport.call('project-preview.cancel.request', { input: { requestId } })
          })
      }

      // Fail closed for any unrecognized non-whitelisted method while remote is active.
      this.recordDiagnostic?.({
        operation: 'ipc',
        phase: 'blocked',
        level: 'warn',
        code: 'PERMISSION_DENIED',
      })
      return async (): Promise<RpcResult<never>> => ({
        ok: false,
        error: {
          code: 'PERMISSION_DENIED',
          message: 'Operation is not supported for remote hosts.',
        },
      })
    }
    return new Proxy(base, {
      get: (target, prop, receiver) => {
        if (prop === 'then') return undefined
        if (typeof prop !== 'string')
          return this.activeHostId === null ? Reflect.get(target, prop, receiver) : undefined
        if (methods.has(prop)) return methods.get(prop)
        // Mapped RPCs, readiness and subscriptions already resolve the owner inside the call.
        // Special methods must also choose local vs remote before capturing the invocation epoch.
        const dynamic =
          DYNAMIC_WORKSPACE_METHODS.has(prop) || UNSUPPORTED_REMOTELY_METHODS.has(prop)
        const known =
          dynamic ||
          Object.hasOwn(REMOTE_WORKSPACE_RPC_METHODS, prop) ||
          prop === 'getRuntimePreparation' ||
          prop === 'cancelSkillDocument' ||
          prop === 'subscribeConversation' ||
          prop === 'subscribeSessionCatalogPush' ||
          prop === 'subscribeCodeIntelligenceChanged' ||
          prop === 'subscribeRuntimePreparationInvalidated'
        if (
          !known &&
          this.activeHostId === null &&
          typeof Reflect.get(target, prop, receiver) !== 'function'
        )
          return resolve(target, prop, receiver)
        const method =
          dynamic || !known
            ? (...args: unknown[]) => {
                const fn = resolve(target, prop, receiver)
                return typeof fn === 'function' ? Reflect.apply(fn, target, args) : noLocal()
              }
            : resolve(target, prop, receiver)
        if (known) methods.set(prop, method)
        return method
      },
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.activationEpoch += 1
    this.workspaceActivationEpoch += 1
    this.activeHostId = null
    this.pendingLocalReadinessInvalidation = false
    this.hostService.attachClientController(undefined)
    this.disposeAllTransports()
    this.hostService.setTransportStatus(undefined)
    this.resetWorkspaceClientState()
    this.skillReads.clear()
    this.unsubscribeLocalConversation()
    this.unsubscribeLocalCatalogPush()
    this.unsubscribeCode?.()
    this.codeListeners.clear()
    this.unsubscribeLocalRuntimePreparationInvalidated()
    this.conversationListeners.clear()
    this.catalogPushListeners.clear()
    this.remoteHostCatalogListeners.clear()
    this.runtimePreparationInvalidatedListeners.clear()
  }

  private isTransportReusable(transport: RemoteClientTransport): boolean {
    const state = transport.getState()
    return state !== 'error' && state !== 'disconnected'
  }

  private resetWorkspaceClientState(preserveInterests = false): void {
    if (!preserveInterests) this.interests.clear()
    // Preserve why a request waiting for admission was interrupted.
    this.workspaceAbortController.abort(
      preserveInterests ? 'connection_unavailable' : 'workspace_switched',
    )
    this.workspaceAbortController = new AbortController()
    for (const controller of this.activeRemotePreviewAborts.values()) {
      controller.abort()
    }
    this.activeRemotePreviewAborts.clear()
    this.clearAllRemoteImageSessions()
    if (this.remoteReadinessInvalidationTimer) {
      clearTimeout(this.remoteReadinessInvalidationTimer)
      this.remoteReadinessInvalidationTimer = undefined
    }
    this.pendingRemoteReadinessAgent = undefined
    this.activeTransport?.clearWorkspaceBuffers()
  }

  private flushLocalWorkspaceReactivation(): void {
    this.onInterestsResyncNeeded?.()
    if (this.pendingLocalReadinessInvalidation) {
      this.pendingLocalReadinessInvalidation = false
      for (const listener of this.runtimePreparationInvalidatedListeners) {
        listener({})
      }
    }
  }

  private openTransport(
    target: RemoteAddedHost,
    relayUrl: string,
    relayToken: string | undefined,
    clientIdentity: ReturnType<RemoteHostDirectory['store']['getSnapshot']>['identity'],
  ): HostTransportEntry {
    const configRevision = this.hostService.getConfigRevision()
    let hasConnectedOnce = false
    let initialRelayError: RelayControlError | null | undefined
    let entry: HostTransportEntry
    const isCurrent = () =>
      !this.disposed && !!entry && this.transports.get(target.hostId) === entry
    const publishStatus = (relayControlError?: RelayControlError | null) => {
      if (!entry) {
        initialRelayError = relayControlError
        return
      }
      if (!isCurrent()) return
      const state = entry.transport.getState()
      this.hostService.setTransportStatus({
        hostId: entry.hostId,
        connectionState: state,
        autoReconnecting: entry.transport.isAutoReconnecting,
        failureReason: entry.transport.failureReason,
        latencyMs: state === 'connected' ? entry.transport.getLatencyMs() : undefined,
        relayControlError,
        configRevision,
      })
    }
    const transport = new RemoteClientTransport({
      host: target,
      relayUrl,
      relayToken,
      clientIdentity,
      authMode: this.options.authMode,
      webSocketFactory: this.options.webSocketFactory,
      createAeadChannel: this.options.createAeadChannel,
      recordDiagnostic: this.recordDiagnostic,
      onRelayControlError: publishStatus,
      onStateChange: (state) => {
        if (!isCurrent()) return
        if (state !== 'connected') {
          entry.connectionEpoch = ++this.nextConnectionEpoch
          entry.pendingDeactivation = undefined
          this.clearHostReadState(entry.hostId)
        }
        if (this.activeEntry !== entry && state === 'disconnected') {
          this.disposeTransport(entry)
          return
        }
        publishStatus()
        if (state !== 'connected' && this.activeEntry === entry)
          this.resetWorkspaceClientState(true)
      },
      onConnected: () => {
        if (!isCurrent()) return
        const isReconnect = hasConnectedOnce
        hasConnectedOnce = true
        if (this.activeHostId === target.hostId) {
          entry.pendingStandbyReadinessInvalidation = undefined
          if (!this.localWorkspace) void this.interests.resync()
          this.onInterestsResyncNeeded?.()
          this.scheduleRemoteReadinessInvalidation(transport, target.hostId, {})
        } else if (isReconnect) {
          recordStandbyReadinessInvalidation(entry, 'all')
        }
      },
      onConversationPatch: (patch, progress) => {
        if (!isCurrent()) return
        const sessionKey = `${entry.hostId}:${patch.session.id}`
        const signature = remoteSessionMetadataSignature(patch.session)
        const previousSignature = this.emittedRemoteSessionSignatures.get(sessionKey)
        if (!progress || signature !== previousSignature) {
          this.emittedRemoteSessionSignatures.delete(sessionKey)
          this.emittedRemoteSessionSignatures.set(sessionKey, signature)
          if (this.emittedRemoteSessionSignatures.size > MAX_REMOTE_SESSION_SIGNATURES) {
            const oldestKey = this.emittedRemoteSessionSignatures.keys().next().value
            if (oldestKey) this.emittedRemoteSessionSignatures.delete(oldestKey)
          }
          const catalogEvent: RemoteHostCatalogEvent = {
            kind: 'session-patch',
            hostId: target.hostId,
            session: patch.session,
          }
          for (const listener of this.remoteHostCatalogListeners) listener(catalogEvent)
        }
        const hardFailedRun = patch.runs.find(
          (run) =>
            run.status === 'failed' &&
            (run.failureKind === 'authentication_required' ||
              run.failureKind === 'runtime_incompatible' ||
              run.failureKind === 'agent_process_crash'),
        )
        if (this.activeEntry !== entry || entry.pendingDeactivation) {
          if (hardFailedRun) {
            recordStandbyReadinessInvalidation(entry, hardFailedRun.agentId)
          }
          return
        }
        for (const listener of this.conversationListeners) listener(patch, progress)
        if (hardFailedRun) {
          this.scheduleRemoteReadinessInvalidation(transport, target.hostId, {
            agentId: hardFailedRun.agentId,
          })
        }
      },
      onSessionCatalogPush: (event) => {
        if (!isCurrent()) return
        if (event.kind === 'session-deleted') {
          this.emittedRemoteSessionSignatures.delete(`${entry.hostId}:${event.sessionId}`)
        }
        // Remote host session catalog pushes stay strictly isolated from local
        // `sessionWorkspaceQueryKeys.catalog` and flow through the host-scoped remote channel.
        const catalogEvent: RemoteHostCatalogEvent = {
          kind: 'catalog-push',
          hostId: target.hostId,
          event,
        }
        for (const listener of this.remoteHostCatalogListeners) listener(catalogEvent)
      },
      onCodeIntelligenceChanged: (event) => {
        if (!isCurrent() || this.activeTransport !== transport) return
        for (const listener of this.codeListeners) listener(event)
      },
      onRuntimePreparationInvalidated: (event) => {
        if (!isCurrent()) return
        if (this.activeHostId === target.hostId) {
          this.scheduleRemoteReadinessInvalidation(transport, target.hostId, event)
        } else {
          recordStandbyReadinessInvalidation(entry, event.agentId ?? 'all')
        }
      },
    })
    entry = {
      hostId: target.hostId,
      transport,
      connectionEpoch: ++this.nextConnectionEpoch,
      lastUsedAt: performance.now(),
      inFlightCount: 0,
    }
    this.transports.set(entry.hostId, entry)
    publishStatus(initialRelayError)
    return entry
  }

  private scheduleRemoteReadinessInvalidation(
    transport: RemoteClientTransport,
    hostId: string,
    event: RuntimePreparationInvalidatedEvent,
  ): void {
    if (this.disposed || this.activeTransport !== transport || this.activeHostId !== hostId) return
    const incoming: RuntimePreparationInvalidatedEvent['agentId'] | 'all' = event.agentId ?? 'all'
    if (this.pendingRemoteReadinessAgent === undefined) {
      this.pendingRemoteReadinessAgent = incoming
    } else if (this.pendingRemoteReadinessAgent !== incoming) {
      this.pendingRemoteReadinessAgent = 'all'
    }
    if (this.remoteReadinessInvalidationTimer) return
    this.remoteReadinessInvalidationTimer = setTimeout(() => {
      const pending = this.pendingRemoteReadinessAgent
      this.remoteReadinessInvalidationTimer = undefined
      this.pendingRemoteReadinessAgent = undefined
      if (this.disposed || this.activeTransport !== transport || this.activeHostId !== hostId) {
        return
      }
      const payload: RuntimePreparationInvalidatedEvent =
        pending && pending !== 'all' ? { agentId: pending } : {}
      for (const listener of this.runtimePreparationInvalidatedListeners) {
        listener(payload)
      }
    }, 250)
  }

  private deleteRemoteImageSession(bufferKey: string): RemoteImageSession | undefined {
    const existing = this.remoteImageSessions.get(bufferKey)
    if (!existing) return undefined
    if (existing.timer) {
      clearTimeout(existing.timer)
      existing.timer = undefined
    }
    this.remoteImageSessions.delete(bufferKey)
    return existing
  }

  private clearAllRemoteImageSessions(): void {
    for (const session of this.remoteImageSessions.values()) {
      if (session.timer) clearTimeout(session.timer)
    }
    this.remoteImageSessions.clear()
    this.onRemoteMediaInvalidated?.()
  }

  private releaseExpiredOrEvictedImageSession(session: RemoteImageSession): void {
    if (session.phase === 'sealed') return
    if (
      this.disposed ||
      this.activeTransport !== session.transport ||
      this.transportConnectionEpoch !== session.connectionEpoch ||
      this.workspaceActivationEpoch !== session.workspaceEpoch ||
      this.activeHostId === null
    ) {
      return
    }
    void session.transport
      .call(
        'conversation.image.write.request',
        { input: { type: 'release', sessionId: session.sessionId, imageId: session.imageId } },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
        this.workspaceAbortController.signal,
      )
      .catch(() => undefined)
  }

  private evictOldestRemoteImageSessions(): void {
    while (this.remoteImageSessions.size >= MAX_REMOTE_IMAGE_SESSIONS) {
      const oldestKey = this.remoteImageSessions.keys().next().value
      if (!oldestKey) break
      const evicted = this.deleteRemoteImageSession(oldestKey)
      if (evicted) this.releaseExpiredOrEvictedImageSession(evicted)
    }
  }

  private armRemoteImageSessionTimer(session: RemoteImageSession, bufferKey: string): void {
    if (session.timer) clearTimeout(session.timer)
    session.timer = setTimeout(() => {
      if (this.remoteImageSessions.get(bufferKey) !== session) return
      session.timer = undefined
      this.remoteImageSessions.delete(bufferKey)
      this.releaseExpiredOrEvictedImageSession(session)
    }, IMAGE_UPLOAD_BUFFER_TTL_MS)
  }

  private markRemoteImageSessionFailed(session: RemoteImageSession, bufferKey: string): void {
    if (this.remoteImageSessions.get(bufferKey) !== session) return
    session.chunks.length = 0
    session.phase = 'failed'
    this.armRemoteImageSessionTimer(session, bufferKey)
  }

  private recordSealedRemoteImage(
    sessionId: string,
    imageId: string,
    transport: RemoteClientTransport,
    connectionEpoch: number,
    workspaceEpoch: number,
  ): void {
    const key = `${sessionId}:${imageId}`
    this.deleteRemoteImageSession(key)
    this.evictOldestRemoteImageSessions()
    this.remoteImageSessions.set(key, {
      transport,
      connectionEpoch,
      workspaceEpoch,
      sessionId,
      imageId,
      phase: 'sealed',
      startOffset: 0,
      nextOffset: 0,
      chunks: [],
    })
  }

  private async writeRemoteConversationImage(
    transport: RemoteClientTransport,
    rawInput: ImageWriteInput,
  ): Promise<RpcResult<ImageWriteState>> {
    const parsed = imageWriteInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid conversation image write input.' },
      }
    }
    const data = parsed.data
    const epoch = this.transportConnectionEpoch
    const wsEpoch = this.workspaceActivationEpoch
    const expectedHostId = this.activeHostId
    const signal = this.workspaceAbortController.signal
    const isEpochAlive = (): boolean =>
      !this.disposed &&
      expectedHostId !== null &&
      this.activeTransport === transport &&
      this.transportConnectionEpoch === epoch &&
      this.activeHostId === expectedHostId &&
      this.workspaceActivationEpoch === wsEpoch

    if (!isEpochAlive()) {
      return connectionUnavailable('Remote host connection changed.')
    }

    if (data.type === 'begin') {
      const res = await transport.call(
        'conversation.image.write.request',
        { input: data },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
        signal,
      )
      if (!res.ok) return res
      if (!isEpochAlive()) {
        return connectionUnavailable('Remote host connection changed.')
      }
      const key = `${data.sessionId}:${res.value.imageId}`
      this.deleteRemoteImageSession(key)
      this.evictOldestRemoteImageSessions()
      const session: RemoteImageSession = {
        transport,
        connectionEpoch: epoch,
        workspaceEpoch: wsEpoch,
        sessionId: data.sessionId,
        imageId: res.value.imageId,
        phase: 'uploading',
        startOffset: res.value.offset,
        nextOffset: res.value.offset,
        chunks: [],
      }
      this.remoteImageSessions.set(key, session)
      this.armRemoteImageSessionTimer(session, key)
      return res
    }

    const bufferKey = `${data.sessionId}:${data.imageId}`
    const session = this.remoteImageSessions.get(bufferKey)
    const sessionMatchesEpoch = Boolean(
      session &&
      session.transport === transport &&
      session.connectionEpoch === epoch &&
      session.workspaceEpoch === wsEpoch,
    )

    if (data.type === 'release') {
      if (!session || !sessionMatchesEpoch) {
        return { ok: true, value: { imageId: data.imageId, offset: 0, ready: false } }
      }
      session.chunks.length = 0
      const res = await transport.call(
        'conversation.image.write.request',
        { input: data },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
        signal,
      )
      if (res.ok || !isEpochAlive()) {
        if (this.remoteImageSessions.get(bufferKey) === session) {
          this.deleteRemoteImageSession(bufferKey)
        }
      } else {
        this.markRemoteImageSessionFailed(session, bufferKey)
      }
      return res
    }

    if (session && !sessionMatchesEpoch) {
      return connectionUnavailable('Remote host connection changed.')
    }
    if (!session || session.phase !== 'uploading') {
      return expiredImageUploadSession()
    }

    const flushBuffered = async (
      startOffset: number,
      chunks: readonly string[],
    ): Promise<RpcResult<ImageWriteState>> => {
      const flushed = await flushImageChunks(
        transport,
        session.sessionId,
        session.imageId,
        startOffset,
        chunks,
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
        signal,
      )
      if (!flushed.ok) {
        this.markRemoteImageSessionFailed(session, bufferKey)
        return flushed
      }
      if (!isEpochAlive()) {
        return connectionUnavailable('Remote host connection changed.')
      }
      if (this.remoteImageSessions.get(bufferKey) !== session || session.phase !== 'uploading') {
        return expiredImageUploadSession()
      }
      return flushed
    }

    if (data.type === 'seal') {
      const expectedByteLength = session.nextOffset
      const pendingChunks = session.chunks.splice(0)
      const pendingStartOffset = session.startOffset
      if (pendingChunks.length > 0) {
        const flushed = await flushBuffered(pendingStartOffset, pendingChunks)
        if (!flushed.ok) return flushed
      }
      const res = await transport.call(
        'conversation.image.write.request',
        { input: data },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
        signal,
      )
      const checked = validateSealedImageWriteReply(
        res,
        session.imageId,
        expectedByteLength,
        'Invalid remote image write reply.',
      )
      if (!checked.ok) {
        if (isEpochAlive() && this.remoteImageSessions.get(bufferKey) === session) {
          this.markRemoteImageSessionFailed(session, bufferKey)
        }
        return checked
      }
      if (isEpochAlive() && this.remoteImageSessions.get(bufferKey) === session) {
        if (session.timer) {
          clearTimeout(session.timer)
          session.timer = undefined
        }
        session.phase = 'sealed'
      }
      return checked
    }

    const chunkBytes = decodedBase64ByteLength(data.data)
    if (chunkBytes <= 0) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Empty image chunk payload.' } }
    }
    this.armRemoteImageSessionTimer(session, bufferKey)

    if (session.chunks.length > 0 && session.nextOffset !== data.offset) {
      const priorChunks = session.chunks.splice(0)
      const priorStart = session.startOffset
      session.startOffset = data.offset
      const flushed = await flushBuffered(priorStart, priorChunks)
      if (!flushed.ok) return flushed
    }

    if (session.chunks.length === 0) {
      session.startOffset = data.offset
    }
    session.chunks.push(data.data)
    session.nextOffset = data.offset + chunkBytes

    if (session.chunks.length < REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS) {
      return {
        ok: true,
        value: {
          imageId: data.imageId,
          offset: session.nextOffset,
          ready: false,
        },
      }
    }

    const batchChunks = session.chunks.splice(0)
    const batchStart = session.startOffset
    session.startOffset = session.nextOffset
    const flushed = await flushBuffered(batchStart, batchChunks)
    if (!flushed.ok) return flushed
    session.startOffset = flushed.value.offset
    session.nextOffset = flushed.value.offset
    this.armRemoteImageSessionTimer(session, bufferKey)
    return flushed
  }

  private trackRemotePreviewAbort(requestId: string | undefined): AbortController | undefined {
    if (!requestId) return undefined
    const existing = this.activeRemotePreviewAborts.get(requestId)
    if (existing) {
      this.activeRemotePreviewAborts.delete(requestId)
      existing.abort()
    }
    while (this.activeRemotePreviewAborts.size >= 32) {
      const oldestKey = this.activeRemotePreviewAborts.keys().next().value
      if (!oldestKey) break
      const oldest = this.activeRemotePreviewAborts.get(oldestKey)
      this.activeRemotePreviewAborts.delete(oldestKey)
      oldest?.abort()
    }
    const controller = new AbortController()
    this.activeRemotePreviewAborts.set(requestId, controller)
    return controller
  }

  private async callRemoteProjectFile(input: ProjectFileReadInput): Promise<RpcResult<unknown>> {
    const transport = this.activeTransport
    if (!transport) return connectionUnavailable()
    const controller = this.trackRemotePreviewAbort(input.requestId)
    const wsSignal = this.workspaceAbortController.signal
    const signal = controller ? AbortSignal.any([controller.signal, wsSignal]) : wsSignal
    try {
      return await transport.call(
        'project-file.read.request',
        { input },
        REMOTE_RPC_TIMEOUT_MS.media,
        signal,
      )
    } finally {
      if (
        input.requestId &&
        controller &&
        this.activeRemotePreviewAborts.get(input.requestId) === controller
      ) {
        this.activeRemotePreviewAborts.delete(input.requestId)
      }
    }
  }

  private async callRemoteProjectImage(input: ProjectImageReadInput): Promise<RpcResult<unknown>> {
    const transport = this.activeTransport
    if (!transport) return connectionUnavailable()
    const controller = this.trackRemotePreviewAbort(input.requestId)
    const wsSignal = this.workspaceAbortController.signal
    const signal = controller ? AbortSignal.any([controller.signal, wsSignal]) : wsSignal
    try {
      return await transport.call(
        'project-image.read.request',
        { input },
        REMOTE_RPC_TIMEOUT_MS.media,
        signal,
      )
    } finally {
      if (
        input.requestId &&
        controller &&
        this.activeRemotePreviewAborts.get(input.requestId) === controller
      ) {
        this.activeRemotePreviewAborts.delete(input.requestId)
      }
    }
  }

  private clearHostReadState(hostId: string): void {
    for (const [requestId, owner] of this.skillReads) {
      if (owner.kind === 'remote' && owner.hostId === hostId && owner.connectionEpoch !== undefined)
        this.skillReads.delete(requestId)
    }
    for (const key of this.emittedRemoteSessionSignatures.keys()) {
      if (key.startsWith(hostId + ':')) this.emittedRemoteSessionSignatures.delete(key)
    }
  }

  private disposeTransport(entry: HostTransportEntry, suppressEmit = false): void {
    if (this.transports.get(entry.hostId) !== entry) return
    const active = this.activeEntry === entry
    this.transports.delete(entry.hostId)
    this.clearHostReadState(entry.hostId)
    try {
      this.hostService.setTransportStatus(
        { hostId: entry.hostId, connectionState: 'disconnected' },
        { suppressEmit },
      )
    } finally {
      entry.transport.dispose()
    }
    if (active && this.activeHostId === entry.hostId && !this.activeEntry)
      this.resetWorkspaceClientState(true)
  }

  private disposeAllTransports(): void {
    for (const entry of this.transports.values()) this.disposeTransport(entry, true)
  }
}
