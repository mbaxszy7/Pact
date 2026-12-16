import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename, extname } from 'node:path'

import type {
  CollaborationSession,
  ConversationImage,
  ConversationPatch,
  ImageWriteInput,
  ImageWriteState,
  RemoteActiveHostContext,
  RemoteAddedHost,
  RemoteAllowedRpcMethod,
  RemoteHostCatalogEvent,
  RemoteHostCatalogSnapshot,
  RemoteHostConnectionState,
  RpcResult,
  RuntimeAgentId,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPage,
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
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import {
  isConfirmedHardRuntimeFailure,
  projectCatalogStateSchema,
  projectSessionDefaultsEditorStateSchema,
  REMOTE_HOST_MAX_UPLOAD_IMAGES,
  runtimePreparationSchema,
  sessionCatalogPageSchema,
  sessionGroupPageSchema,
  sessionPageSchema,
  sessionSettingsEditorStateSchema,
} from '@pact/contracts'
import {
  IMAGE_IO_BYTES,
  IMAGE_ORIGINAL_WORK_BYTES,
  imageWriteInputSchema,
  imageWriteStateSchema,
  REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS,
} from '@pact/contracts/images'

import type { UtilityProcessClient } from '../../utility-process/client'
import type { RemoteHostService } from '../remote-host/remote-host-service'
import type { WorkspaceRpcClient } from './workspace-rpc-client'

import { RemoteClientTransport } from './remote-client-transport'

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
  'prepareSessionCreation',
  'createSession',
  'getSessionCreationState',
  'archiveSession',
  'restoreSession',
  'prepareDeleteSession',
  'confirmDeleteSession',
  'resolveNativeSession',
])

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

function superseded(): RpcResult<never> {
  return unavailable('Remote host connection was superseded.')
}

function skewConflict(): RpcResult<never> {
  return {
    ok: false,
    error: { code: 'CONFLICT', message: 'Remote session catalog changed while loading. Retry.' },
  }
}

const UNSUPPORTED_REMOTELY_METHODS = new Set<string>([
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

/**
 * Compile-time checked mapping from routed `UtilityProcessClient` workspace methods to canonical
 * `@pact/contracts` `RemoteAllowedRpcMethod` wire names (single source of truth).
 */
export const REMOTE_WORKSPACE_RPC_METHODS: Readonly<
  Record<string, { readonly rpc: RemoteAllowedRpcMethod; readonly wrapInput: boolean }>
> = {
  getRuntimePreparation: { rpc: 'runtime-preparation.get.request', wrapInput: true },
  getProjectSessionDefaultsEditorState: {
    rpc: 'project-session-defaults.get.request',
    wrapInput: true,
  },
  saveProjectSessionDefaults: { rpc: 'project-session-defaults.save.request', wrapInput: true },
  resetProjectSessionDefaults: { rpc: 'project-session-defaults.reset.request', wrapInput: true },
  readProjectContext: { rpc: 'project-context.read.request', wrapInput: true },
  renameProject: { rpc: 'project-catalog.rename.request', wrapInput: true },
  archiveProject: { rpc: 'project-catalog.archive.request', wrapInput: true },
  restoreProject: { rpc: 'project-catalog.restore.request', wrapInput: true },
  listProjectWorktrees: { rpc: 'project-worktrees.list.request', wrapInput: true },
  prepareWorkspaceArchive: { rpc: 'workspace-archive.prepare.request', wrapInput: true },
  readWorkspaceArchive: { rpc: 'workspace-archive.read.request', wrapInput: true },
  cancelWorkspaceArchive: { rpc: 'workspace-archive.cancel.request', wrapInput: true },
  resolveNativeSession: { rpc: 'native-session.resolve.request', wrapInput: true },
  getSessionPage: { rpc: 'session-page.get.request', wrapInput: true },
  getSessionGroups: { rpc: 'session-groups.get.request', wrapInput: true },
  getSessionGroup: { rpc: 'session-group.get.request', wrapInput: true },
  getSessionMembership: { rpc: 'session-membership.get.request', wrapInput: true },
  locateSessionNavigation: { rpc: 'session-navigation.locate.request', wrapInput: true },
  createSessionGroup: { rpc: 'session-group.create.request', wrapInput: true },
  updateSessionGroup: { rpc: 'session-group.update.request', wrapInput: true },
  moveSessionGroup: { rpc: 'session-group.move.request', wrapInput: true },
  dissolveSessionGroup: { rpc: 'session-group.dissolve.request', wrapInput: true },
  setSessionGroup: { rpc: 'session-group.set.request', wrapInput: true },
  getSessionCreationState: { rpc: 'session-creation.state.request', wrapInput: true },
  prepareSessionCreation: { rpc: 'session-creation.prepare.request', wrapInput: true },
  createSession: { rpc: 'session.create.request', wrapInput: true },
  renameSession: { rpc: 'session.rename.request', wrapInput: true },
  markSessionRead: { rpc: 'session.mark-read.request', wrapInput: true },
  archiveSession: { rpc: 'session.archive.request', wrapInput: true },
  restoreSession: { rpc: 'session.restore.request', wrapInput: true },
  prepareDeleteSession: { rpc: 'session.delete.prepare.request', wrapInput: true },
  confirmDeleteSession: { rpc: 'session.delete.confirm.request', wrapInput: true },
  setSessionSidebarHidden: { rpc: 'session-sidebar-hidden.set.request', wrapInput: true },
  setSessionPinned: { rpc: 'session-pin.set.request', wrapInput: true },
  getSessionSettings: { rpc: 'session-settings.get.request', wrapInput: true },
  saveSessionSettings: { rpc: 'session-settings.save.request', wrapInput: true },
  saveSessionPermission: { rpc: 'session-permission.save.request', wrapInput: true },
  saveSessionSpeed: { rpc: 'session-speed.save.request', wrapInput: true },
  forkSession: { rpc: 'session.fork.request', wrapInput: true },
  getConversation: { rpc: 'conversation.get.request', wrapInput: true },
  sendConversationMessage: { rpc: 'conversation.send.request', wrapInput: true },
  writeConversationInput: { rpc: 'conversation.input.request', wrapInput: true },
  stopConversation: { rpc: 'conversation.stop.request', wrapInput: true },
  resolveReturnedInput: { rpc: 'conversation.returned-input.request', wrapInput: true },
  getSessionUsage: { rpc: 'conversation.usage.get.request', wrapInput: true },
  respondLoopBreaker: { rpc: 'conversation.breaker.respond.request', wrapInput: true },
  steerQueuedConversationMessage: { rpc: 'conversation.queue.steer.request', wrapInput: true },
  returnQueuedConversationMessage: { rpc: 'conversation.queue.return.request', wrapInput: true },
  removeQueuedConversationMessage: { rpc: 'conversation.queue.remove.request', wrapInput: true },
  resumeConversationQueue: { rpc: 'conversation.queue.resume.request', wrapInput: true },
  setConversationQueueEnabled: { rpc: 'conversation.queue.enabled.request', wrapInput: true },
  actOnCollaboration: { rpc: 'collaboration.action.request', wrapInput: true },
  respondRoleDelegation: { rpc: 'delegation.respond.request', wrapInput: true },
  revokeDelegationPolicy: { rpc: 'delegation.policy.revoke.request', wrapInput: true },
  resolveLeadHandoffProposal: {
    rpc: 'conversation.resolve-lead-handoff.request',
    wrapInput: true,
  },
  readNativeInput: { rpc: 'native-input.read.request', wrapInput: true },
  respondNativeInput: { rpc: 'native-input.respond.request', wrapInput: true },
  confirmNativeInputURL: { rpc: 'native-input.opened.request', wrapInput: true },
  respondNativePermission: { rpc: 'native-permission.respond.request', wrapInput: true },
  saveCommentDraft: { rpc: 'comment-draft.save.request', wrapInput: true },
  removeCommentDraft: { rpc: 'comment-draft.remove.request', wrapInput: true },
  readSkillCatalog: { rpc: 'skills.read.request', wrapInput: true },
  readSkillDocument: { rpc: 'skill-document.read.request', wrapInput: true },
  createSideChat: { rpc: 'side-chat.create.request', wrapInput: true },
  readCreateSideChatReceipt: { rpc: 'side-chat.create-receipt.request', wrapInput: true },
  listSideChats: { rpc: 'side-chat.list.request', wrapInput: true },
  discardEmptySideChat: { rpc: 'side-chat.discard-empty.request', wrapInput: true },
  syncSideChatToMain: { rpc: 'side-chat.sync-main.request', wrapInput: true },
  readSyncSideChatReceipt: { rpc: 'side-chat.sync-main-receipt.request', wrapInput: true },
  readSessionDiff: { rpc: 'session-diff.read.request', wrapInput: true },
  readSessionDiffFile: { rpc: 'session-diff.file-read.request', wrapInput: true },
  readWorkingTreeDiff: { rpc: 'working-tree-diff.read.request', wrapInput: true },
  readWorkingTreeDiffFile: { rpc: 'working-tree-diff.file-read.request', wrapInput: true },
  readWorkspaceChanges: { rpc: 'workspace-changes.read.request', wrapInput: true },
  readWorkspaceChangeFile: { rpc: 'workspace-changes.file-read.request', wrapInput: true },
  undoWorkspaceChanges: { rpc: 'workspace-changes.undo.request', wrapInput: true },
  readProjectFile: { rpc: 'project-file.read.request', wrapInput: true },
  readProjectImage: { rpc: 'project-image.read.request', wrapInput: true },
  listProjectScripts: { rpc: 'project-scripts.list.request', wrapInput: true },
  runProjectScript: { rpc: 'project-scripts.run.request', wrapInput: true },
  searchWorkspace: { rpc: 'workspace-search.query.request', wrapInput: true },
  searchWorkspaceFiles: { rpc: 'workspace-search.files.request', wrapInput: true },
  listSessionCheckpoints: { rpc: 'session-checkpoints.list.request', wrapInput: true },
  previewSessionCheckpointRestore: {
    rpc: 'session-checkpoints.preview-restore.request',
    wrapInput: true,
  },
  restoreSessionCheckpoint: { rpc: 'session-checkpoints.restore.request', wrapInput: true },
  restoreAndForkSessionCheckpoint: {
    rpc: 'session-checkpoints.restore-and-fork.request',
    wrapInput: true,
  },
  bindSessionWorktree: { rpc: 'session-worktree.bind.request', wrapInput: true },
  recreateSessionWorktree: { rpc: 'session-worktree.recreate.request', wrapInput: true },
  inspectWorktreeDelivery: { rpc: 'worktree-delivery.inspect.request', wrapInput: true },
  commitWorktree: { rpc: 'worktree-delivery.commit.request', wrapInput: true },
  squashMergeWorktree: { rpc: 'worktree-delivery.squash-merge.request', wrapInput: true },
  undoWorktreeMerge: { rpc: 'worktree-delivery.undo-merge.request', wrapInput: true },
  getProviderUsage: { rpc: 'provider-usage.get.request', wrapInput: true },
  refreshProviderUsage: { rpc: 'provider-usage.refresh.request', wrapInput: true },
  cancelProviderUsage: { rpc: 'provider-usage.cancel.request', wrapInput: true },
  getRemoteTerminalCapabilities: { rpc: 'terminal.capabilities.request', wrapInput: false },
  listTerminals: { rpc: 'terminal.list.request', wrapInput: true },
  claimTerminalControl: { rpc: 'terminal.claim-control.request', wrapInput: true },
  createTerminal: { rpc: 'terminal.create.request', wrapInput: true },
  writeTerminal: { rpc: 'terminal.write.request', wrapInput: true },
  resizeTerminal: { rpc: 'terminal.resize.request', wrapInput: true },
  closeTerminal: { rpc: 'terminal.close.request', wrapInput: true },
  readRemoteTerminalView: { rpc: 'terminal.remote-view.request', wrapInput: true },
  readTerminalTail: { rpc: 'terminal.tail.request', wrapInput: true },
}

const MAX_REMOTE_SESSION_SIGNATURES = 256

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

export interface ActiveHostRouterOptions {
  readonly onInterestsResyncNeeded?: (() => void) | undefined
  readonly recordDiagnostic?: ((event: DiagnosticEvent) => void) | undefined
}

/**
 * Coordinates the V1 single active remote connection and routes workspace-scoped RPCs cleanly
 * between `localUtilityClient` and the active `RemoteClientTransport`.
 *
 * Key invariants:
 * - At most 1 remote host transport is connected at any time; connecting to another host tears down
 *   the previous one immediately.
 * - Browsing a remote host tree via `readRemoteHostCatalog` connects/reuses the single transport
 *   WITHOUT hijacking an active local workspace (`activeHostId` stays `null` until user explicitly
 *   opens or creates a remote session via `activateHost`).
 * - Monotonic `activationEpoch` prevents slow connects from overwriting a later switch back to local.
 * - Remote disconnects NEVER trigger `localUtilityClient.recoverSessionOrganization()`.
 * - Transport connect/reconnect & host switches trigger `onInterestsResyncNeeded` so `conversation.interests`
 *   are immediately restored on the remote Host or local Utility.
 */
export class ActiveHostRouter {
  private readonly localUtility: UtilityProcessClient
  private readonly hostService: RemoteHostService
  private readonly onInterestsResyncNeeded: (() => void) | undefined
  private readonly recordDiagnostic: ((event: DiagnosticEvent) => void) | undefined

  private activeTransport: RemoteClientTransport | undefined
  private activeHostId: string | null = null
  private activationEpoch = 0
  /** Monotonic epoch incremented ONLY on actual active-workspace host switches (never on sidebar preview connects). */
  private workspaceActivationEpoch = 0
  private readonly conversationListeners = new Set<
    (patch: ConversationPatch, progress: boolean) => void
  >()
  private readonly catalogPushListeners = new Set<(event: SessionCatalogPushEvent) => void>()
  private readonly remoteHostCatalogListeners = new Set<(event: RemoteHostCatalogEvent) => void>()
  private readonly emittedRemoteSessionSignatures = new Map<string, string>()
  private readonly remoteImageSessions = new Map<string, RemoteImageSession>()
  private transportConnectionEpoch = 0
  private legacySingleChunkEpoch: number | undefined
  private appendBatchConfirmedEpoch: number | undefined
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

  constructor(
    localUtility: UtilityProcessClient,
    hostService: RemoteHostService,
    options?: ActiveHostRouterOptions,
  ) {
    this.localUtility = localUtility
    this.hostService = hostService
    this.onInterestsResyncNeeded = options?.onInterestsResyncNeeded
    this.recordDiagnostic = options?.recordDiagnostic

    this.unsubscribeLocalConversation = this.localUtility.subscribeConversation(
      (patch, progress) => {
        if (this.activeHostId !== null) return
        for (const listener of this.conversationListeners) listener(patch, progress)
      },
    )
    const rawCatalogUnsub = this.localUtility.subscribeSessionCatalogPush?.((event) => {
      // Local sidebar catalog stays live even while a remote workspace is open.
      for (const listener of this.catalogPushListeners) listener(event)
    })
    this.unsubscribeLocalCatalogPush =
      typeof rawCatalogUnsub === 'function' ? rawCatalogUnsub : () => undefined
    const rawPrepUnsub = this.localUtility.subscribeRuntimePreparationInvalidated?.((event) => {
      if (this.activeHostId !== null) {
        this.pendingLocalReadinessInvalidation = true
        return
      }
      for (const listener of this.runtimePreparationInvalidatedListeners) listener(event)
    })
    this.unsubscribeLocalRuntimePreparationInvalidated =
      typeof rawPrepUnsub === 'function' ? rawPrepUnsub : () => undefined
  }

  getActiveHostId(): string | null {
    return this.activeHostId
  }

  isRemoteActive(): boolean {
    return this.activeHostId !== null
  }

  hasActiveTransport(): boolean {
    return this.activeTransport !== undefined
  }

  getRemoteInterestSyncEpoch(): string | undefined {
    if (this.activeHostId === null || this.activeTransport?.getState() !== 'connected') {
      return undefined
    }
    return `${this.activeHostId}:${this.workspaceActivationEpoch}:${this.transportConnectionEpoch}`
  }

  subscribeRemoteHostCatalog(listener: (event: RemoteHostCatalogEvent) => void): () => void {
    this.remoteHostCatalogListeners.add(listener)
    return () => {
      this.remoteHostCatalogListeners.delete(listener)
    }
  }

  /**
   * Unconditionally tears down any transport connected to `hostId` — whether it is the active
   * remote workspace OR a sidebar-browsing preview transport opened while on local workspace.
   */
  disconnectHost(hostId: string): void {
    if (this.disposed) return
    if (this.activeHostId === hostId) {
      this.activationEpoch += 1
      this.resetToLocalSync()
      return
    }
    if (this.activeTransport?.host.hostId === hostId) {
      this.activationEpoch += 1
      this.disposeTransport()
    }
  }

  /**
   * Switches the active workspace target (`null` = local computer, `hostId` = remote host).
   * Enforces V1 single active remote connection by disposing any prior transport on switch.
   * Returns `true` ONLY when activation completed for `hostId` without being superseded.
   */
  async activateHost(hostId: string | null): Promise<boolean> {
    if (this.disposed) return false
    const epoch = ++this.activationEpoch

    if (hostId === null) {
      this.resetToLocalSync()
      return true
    }

    const unlocked = this.hostService.store.ensureSecretsUnlocked()
    const snap = this.hostService.store.getSnapshot()
    const target = snap.addedHosts.find((h) => h.hostId === hostId)
    if (!unlocked || !target || !snap.relayUrl) {
      this.resetToLocalSync()
      return false
    }

    if (
      this.activeTransport &&
      this.activeTransport.host.hostId === hostId &&
      this.isTransportReusable(this.activeTransport)
    ) {
      if (this.activeHostId !== hostId) {
        this.workspaceActivationEpoch += 1
      }
      this.activeHostId = hostId
      this.pushRemoteContext(
        target,
        this.activeTransport.getState(),
        this.activeTransport.getLatencyMs(),
      )
      this.onInterestsResyncNeeded?.()
      return true
    }

    if (this.activeHostId !== hostId) {
      this.workspaceActivationEpoch += 1
    }
    this.activeHostId = hostId
    this.pushRemoteContext(target, 'connecting', undefined)
    const transport = this.openSingleTransport(
      target,
      snap.relayUrl,
      snap.relayToken,
      snap.identity,
    )
    await transport.waitUntilConnected(8_000)
    if (epoch !== this.activationEpoch || this.disposed || this.activeTransport !== transport) {
      return false
    }
    this.pushRemoteContext(target, transport.getState(), transport.getLatencyMs())
    return true
  }

  /**
   * Reads a remote host's project list, bounded paginated sessions (up to 64 projects / 256 sessions),
   * and sanitized agent readiness for rendering the sidebar's flat-peer `Remote control - <Name>` tree
   * without disturbing an active local workspace (`activeHostId === null`).
   */
  async readRemoteHostCatalog(hostId: string): Promise<RpcResult<RemoteHostCatalogSnapshot>> {
    if (this.disposed) return unavailable('Router disposed.')
    const unlocked = this.hostService.store.ensureSecretsUnlocked()
    const snap = this.hostService.store.getSnapshot()
    const target = snap.addedHosts.find((h) => h.hostId === hostId)
    if (!target) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Remote device not found.' } }
    }
    if (!snap.relayUrl) return unavailable('Relay server is not configured.')
    if (!unlocked) return unavailable('Remote credentials could not be unlocked.')

    // V1 single active remote connection: if currently viewing Host A and user expands Host B,
    // cleanly reset active workspace back to local before swapping the single WSS transport to B.
    if (this.activeHostId !== null && this.activeHostId !== hostId) {
      this.activationEpoch += 1
      this.resetToLocalSync()
    }

    let transport = this.activeTransport
    if (!transport || transport.host.hostId !== hostId || !this.isTransportReusable(transport)) {
      const epoch = ++this.activationEpoch
      transport = this.openSingleTransport(target, snap.relayUrl, snap.relayToken, snap.identity)
      await transport.waitUntilConnected(8_000)
      if (epoch !== this.activationEpoch || this.disposed || this.activeTransport !== transport) {
        return superseded()
      }
    }

    const expectedTransport = transport
    const isStillCurrent = (): boolean =>
      !this.disposed &&
      this.activeTransport === expectedTransport &&
      this.hostService.store.getSnapshot().addedHosts.some((h) => h.hostId === hostId)

    const [projectsRes, prepRes] = await Promise.all([
      expectedTransport.call('project-catalog.get.request'),
      expectedTransport.call('runtime-preparation.get.request', { input: {} }),
    ])
    if (!isStillCurrent()) return superseded()
    if (!projectsRes.ok) return projectsRes
    const parsedProjects = projectCatalogStateSchema.safeParse(projectsRes.value)
    if (!parsedProjects.success) return unavailable('Invalid remote project catalog.')

    let readyAgents: RuntimeAgentId[] | undefined
    if (prepRes.ok) {
      const parsedPrep = runtimePreparationSchema.safeParse(prepRes.value)
      if (parsedPrep.success) {
        readyAgents = parsedPrep.data.agents
          .filter((a) => a.enabled !== false && !isConfirmedHardRuntimeFailure(a))
          .map((a) => a.agentId)
      }
    }

    const projects = parsedProjects.data.projects.slice(0, 64)
    const MAX_TOTAL_SESSIONS = 256
    const MAX_TOTAL_GROUPS = 256
    const INITIAL_GROUP_PAGES_PER_PROJECT = 4
    const INITIAL_PINNED_PAGES_PER_PROJECT = 3
    const INITIAL_SCOPE_PAGES = 8

    type ProjectReadStage = {
      projectId: string
      isStub: boolean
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
        isStub: false,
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
          if (gPage === 0 && groupsRes.error.message.startsWith('stub')) {
            stage.isStub = true
            break
          }
          if (groupsRes.error.code === 'CONFLICT') return 'skew'
          return groupsRes
        }
        const parsedGroups = sessionGroupPageSchema.safeParse(groupsRes.value)
        if (!parsedGroups.success || parsedGroups.data.projectId !== projectId) {
          return unavailable('Invalid remote session groups page.')
        }
        if (
          stage.groupRevision !== undefined &&
          parsedGroups.data.revision !== stage.groupRevision
        ) {
          return 'skew'
        }
        stage.groupRevision = parsedGroups.data.revision
        let stoppedAtSlotCap = false
        for (const g of parsedGroups.data.groups) {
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
        const nextGroupCursor = parsedGroups.data.nextCursor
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
          if (page === 0 && res.error.message.startsWith('stub')) {
            stage.isStub = true
            return stage
          }
          if (res.error.code === 'CONFLICT') return 'skew'
          return res
        }
        const parsed = sessionPageSchema.safeParse(res.value)
        if (
          !parsed.success ||
          parsed.data.projectId !== projectId ||
          !samePageScope(parsed.data.scope, pinnedScope)
        ) {
          return unavailable('Invalid remote session page.')
        }
        if (
          (stage.groupRevision !== undefined &&
            parsed.data.groupRevision !== stage.groupRevision) ||
          (stage.catalogRevision !== undefined && parsed.data.revision !== stage.catalogRevision)
        ) {
          return 'skew'
        }
        stage.groupRevision = parsed.data.groupRevision
        stage.catalogRevision = parsed.data.revision
        let stoppedMidPage = false
        for (const item of parsed.data.sessions) {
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
        const nextCursor = parsed.data.nextCursor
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
      if (stage.isStub) {
        let cursor: SessionCatalogPage['nextCursor']
        let lastCursorKey: string | undefined
        const seenBody = new Set<string>()
        for (let page = 0; page < INITIAL_SCOPE_PAGES; page += 1) {
          if (stage.bodySessions.length >= maxBodySlots) break
          if (!isStillCurrent()) return superseded()
          // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded stub fallback pagination.
          const pageRes = await expectedTransport.call('session-catalog.get.request', {
            input: cursor ? { projectId: stage.projectId, cursor } : { projectId: stage.projectId },
          })
          if (!isStillCurrent()) return superseded()
          if (!pageRes.ok) return pageRes
          const parsedPage = sessionCatalogPageSchema.safeParse(pageRes.value)
          if (!parsedPage.success) return unavailable('Invalid remote session catalog page.')
          for (const item of parsedPage.data.sessions) {
            if (stage.bodySessions.length >= maxBodySlots) break
            if (!seenBody.has(item.id)) {
              seenBody.add(item.id)
              stage.bodySessions.push(item)
            }
          }
          const nextCursor = parsedPage.data.nextCursor
          const nextCursorKey = nextCursor ? JSON.stringify(nextCursor) : undefined
          if (
            !nextCursor ||
            nextCursorKey === lastCursorKey ||
            stage.bodySessions.length >= maxBodySlots
          ) {
            break
          }
          cursor = nextCursor
          lastCursorKey = nextCursorKey
        }
        return 'ok'
      }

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
          const parsed = sessionPageSchema.safeParse(res.value)
          if (
            !parsed.success ||
            parsed.data.projectId !== stage.projectId ||
            !samePageScope(parsed.data.scope, scope)
          ) {
            return unavailable('Invalid remote session page.')
          }
          if (
            (stage.groupRevision !== undefined &&
              parsed.data.groupRevision !== stage.groupRevision) ||
            (stage.catalogRevision !== undefined && parsed.data.revision !== stage.catalogRevision)
          ) {
            return 'skew'
          }
          stage.groupRevision = parsed.data.groupRevision
          stage.catalogRevision = parsed.data.revision
          let stoppedMidPage = false
          for (const item of parsed.data.sessions) {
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
          const nextCursor = parsed.data.nextCursor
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
    forwardedInput?: Parameters<UtilityProcessClient['getRuntimePreparation']>[0],
  ): ReturnType<UtilityProcessClient['getRuntimePreparation']> {
    let remoteRes = await transport.call(
      'runtime-preparation.get.request',
      forwardedInput ? { input: forwardedInput } : undefined,
    )
    // Backward compatibility with older Remote Hosts whose strict schema only accepts
    // `{ forceRefresh, scopeAgents }`: downgrade gracefully on VALIDATION when new optional fields were sent.
    const hasNewFields = Boolean(
      forwardedInput &&
      (forwardedInput.cachedOnly !== undefined ||
        forwardedInput.refreshShellPath !== undefined ||
        (forwardedInput.agentIds && forwardedInput.agentIds.length > 0)),
    )
    if (!remoteRes.ok && remoteRes.error.code === 'VALIDATION' && hasNewFields && forwardedInput) {
      const legacyForce = Boolean(
        forwardedInput.forceRefresh ||
        forwardedInput.refreshShellPath ||
        (forwardedInput.agentIds && forwardedInput.agentIds.length > 0),
      )
      const legacyInput: Record<string, unknown> = {
        ...(legacyForce ? { forceRefresh: true } : {}),
        ...(forwardedInput.scopeAgents?.length ? { scopeAgents: forwardedInput.scopeAgents } : {}),
      }
      remoteRes = await transport.call(
        'runtime-preparation.get.request',
        Object.keys(legacyInput).length > 0 ? { input: legacyInput } : undefined,
      )
    }
    if (!remoteRes.ok) return remoteRes
    const parsedPrep = runtimePreparationSchema.safeParse(remoteRes.value)
    return parsedPrep.success
      ? { ok: true, value: parsedPrep.data }
      : {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Invalid remote runtime preparation response.',
          },
        }
  }

  private async ensureTransportForHost(
    hostId: string,
    allowSwitch = false,
  ): Promise<RpcResult<RemoteClientTransport>> {
    if (this.disposed) {
      return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'Router disposed.' } }
    }
    const unlocked = this.hostService.store.ensureSecretsUnlocked()
    const snap = this.hostService.store.getSnapshot()
    const target = snap.addedHosts.find((h) => h.hostId === hostId)
    if (!target) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Remote device not found.' } }
    }
    if (!snap.relayUrl || !unlocked) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host is not connected.' },
      }
    }
    let transport = this.activeTransport
    if (!transport || transport.host.hostId !== hostId || !this.isTransportReusable(transport)) {
      if (this.activeHostId !== null && this.activeHostId !== hostId) {
        if (!allowSwitch) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'Remote host is not connected.',
            },
          }
        }
        this.activationEpoch += 1
        this.resetToLocalSync()
      }
      const epoch = ++this.activationEpoch
      transport = this.openSingleTransport(target, snap.relayUrl, snap.relayToken, snap.identity)
      await transport.waitUntilConnected(8_000)
      if (epoch !== this.activationEpoch || this.disposed || this.activeTransport !== transport) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection was superseded.' },
        }
      }
    }
    return { ok: true, value: transport }
  }

  private async callRemoteHostMethod(
    hostId: string,
    rpc: RemoteAllowedRpcMethod,
    payload?: Record<string, unknown>,
  ): Promise<RpcResult<unknown>> {
    const ensured = await this.ensureTransportForHost(hostId, true)
    if (!ensured.ok) return ensured
    const expectedTransport = ensured.value
    const result = await expectedTransport.call(rpc, payload)
    const stillCurrent =
      !this.disposed &&
      this.activeTransport === expectedTransport &&
      this.hostService.store.getSnapshot().addedHosts.some((h) => h.hostId === hostId)
    if (!stillCurrent) {
      if (!result.ok && result.error.code === 'UNCERTAIN') {
        return result
      }
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection was superseded.' },
      }
    }
    return result
  }

  private async readRemoteRuntimePreparation(
    hostId: string,
    forwardedInput?: Parameters<UtilityProcessClient['getRuntimePreparation']>[0],
  ): ReturnType<UtilityProcessClient['getRuntimePreparation']> {
    const ensured = await this.ensureTransportForHost(hostId)
    if (!ensured.ok) return ensured
    const expectedTransport = ensured.value
    const result = await this.callRemoteRuntimePreparation(expectedTransport, forwardedInput)
    const stillCurrent =
      !this.disposed &&
      this.activeTransport === expectedTransport &&
      this.hostService.store.getSnapshot().addedHosts.some((h) => h.hostId === hostId)
    if (!stillCurrent) {
      if (!result.ok && result.error.code === 'UNCERTAIN') {
        return result
      }
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection was superseded.' },
      }
    }
    return result
  }

  private async readRemoteSessionSettings(
    input: SessionSettingsInput,
  ): Promise<RpcResult<SessionSettingsEditorState>> {
    const hostId = this.activeHostId
    const workspaceEpoch = this.workspaceActivationEpoch
    const transport = this.activeTransport
    const connEpoch = this.transportConnectionEpoch
    if (!hostId || !transport) {
      return unavailable('Remote host is not connected.')
    }
    const res = await transport.call('session-settings.get.request', { input })
    if (!res.ok) return res
    if (
      this.disposed ||
      this.activeHostId !== hostId ||
      this.workspaceActivationEpoch !== workspaceEpoch
    ) {
      return superseded()
    }
    const parsedEditor = sessionSettingsEditorStateSchema.safeParse(res.value)
    if (!parsedEditor.success) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Remote host returned an invalid response for session-settings.get.request.',
        },
      }
    }
    const editor = parsedEditor.data
    const sameLiveConnection = (): boolean =>
      !this.disposed &&
      this.activeHostId === hostId &&
      this.workspaceActivationEpoch === workspaceEpoch &&
      this.activeTransport === transport &&
      this.transportConnectionEpoch === connEpoch &&
      transport.getState() === 'connected'

    if (
      !editor.session.parentSessionId &&
      editor.effectiveDefaultPermissionMode === undefined &&
      editor.session.settings.lead.permissionMode === 'full' &&
      sameLiveConnection()
    ) {
      const defaultsRes = await transport.call('project-session-defaults.get.request', {
        input: {
          projectId: editor.session.projectId,
          requestedAgents: [editor.session.settings.lead.agentId],
        },
      })
      if (
        this.disposed ||
        this.activeHostId !== hostId ||
        this.workspaceActivationEpoch !== workspaceEpoch
      ) {
        return superseded()
      }
      if (sameLiveConnection() && defaultsRes.ok) {
        const parsedDefaults = projectSessionDefaultsEditorStateSchema.safeParse(defaultsRes.value)
        const fallbackMode = parsedDefaults.success
          ? parsedDefaults.data.effective?.settings.permissionMode
          : undefined
        if (fallbackMode !== undefined) {
          return { ok: true, value: { ...editor, effectiveDefaultPermissionMode: fallbackMode } }
        }
      }
    }
    return { ok: true, value: editor }
  }

  /**
   * Creates a narrow routed `UtilityProcessClient` proxy for workspace IPC handlers
   * (conversation, search, provider-usage, workspace diffs/files/sessions).
   * Permanently local modules receive `localUtility` directly and NEVER pass through this router.
   */
  createRoutedWorkspaceClient(): UtilityProcessClient &
    Pick<WorkspaceRpcClient, 'getRemoteTerminalCapabilities'> {
    return new Proxy(this.localUtility, {
      get: (target, prop, receiver) => {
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
        if (prop === 'subscribeRuntimePreparationInvalidated') {
          return (listener: (event: RuntimePreparationInvalidatedEvent) => void) => {
            this.runtimePreparationInvalidatedListeners.add(listener)
            return () => {
              this.runtimePreparationInvalidatedListeners.delete(listener)
            }
          }
        }

        const key = typeof prop === 'string' ? prop : ''

        if (key === 'getRemoteTerminalCapabilities') {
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
            return async (): Promise<RpcResult<never>> =>
              unavailable('Remote host is not connected.')
          }
          return () => transport.call('terminal.capabilities.request')
        }

        if (key === 'getRuntimePreparation') {
          return async (
            input?: Parameters<UtilityProcessClient['getRuntimePreparation']>[0],
          ): ReturnType<UtilityProcessClient['getRuntimePreparation']> => {
            const targetHostKey = input?.targetHostKey
            if (targetHostKey !== undefined) {
              const {
                targetHostKey: _omittedTarget,
                expectedHostKey: _omittedExpected,
                ...rest
              } = input ?? {}
              const forwardedInput = Object.keys(rest).length > 0 ? rest : undefined
              if (targetHostKey === 'local') {
                return target.getRuntimePreparation(forwardedInput)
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
            const startHostKey =
              this.activeHostId === null ? 'local' : `remote:${this.activeHostId}`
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
            let result: Awaited<ReturnType<UtilityProcessClient['getRuntimePreparation']>>
            if (this.activeHostId === null) {
              result = await target.getRuntimePreparation(forwardedInput)
            } else {
              const transport = startTransport
              if (!transport) {
                return {
                  ok: false,
                  error: {
                    code: 'RUNTIME_UNAVAILABLE',
                    message: 'Remote host is not connected.',
                  },
                }
              }
              result = await this.callRemoteRuntimePreparation(transport, forwardedInput)
            }
            if (expectedHostKey !== undefined) {
              const endHostKey =
                this.activeHostId === null ? 'local' : `remote:${this.activeHostId}`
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

        // Local sidebar catalog queries ALWAYS run against local Utility unless an explicit
        // `targetHostKey` ('local' | 'remote:<hostId>') directs the call to a specific owning host.
        const localFn: unknown = Reflect.get(target, prop, receiver)
        const mapped = REMOTE_WORKSPACE_RPC_METHODS[key]
        if (typeof localFn === 'function' && mapped) {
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
                  return Reflect.apply(localFn, target, [record, ...restArgs])
                }
                if (
                  typeof targetHostKey === 'string' &&
                  REMOTE_TARGET_HOST_KEY_RE.test(targetHostKey)
                ) {
                  const targetHostId = targetHostKey.slice('remote:'.length)
                  if (
                    (key === 'prepareSessionCreation' || key === 'createSession') &&
                    this.activeHostId !== targetHostId
                  ) {
                    return Promise.resolve({
                      ok: false,
                      error: {
                        code: 'CONFLICT',
                        message: 'Active host changed before session creation started.',
                      },
                    })
                  }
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
            if (this.activeHostId === null || ALWAYS_LOCAL_SIDEBAR_METHODS.has(key)) {
              return Reflect.apply(localFn, target, args)
            }
            const transport = this.activeTransport
            if (!transport) {
              return Promise.resolve({
                ok: false,
                error: {
                  code: 'RUNTIME_UNAVAILABLE',
                  message: 'Remote host is not connected.',
                },
              })
            }
            if (!mapped.wrapInput || firstArg === undefined) {
              return transport.call(mapped.rpc)
            }
            return transport.call(mapped.rpc, { input: firstArg })
          }
        }

        if (this.activeHostId === null || ALWAYS_LOCAL_SIDEBAR_METHODS.has(key)) {
          return typeof localFn === 'function' ? localFn.bind(target) : localFn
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
        if (!transport) {
          return async (): Promise<RpcResult<never>> => ({
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'Remote host is not connected.',
            },
          })
        }

        if (key === 'getDefaultSessionSettingsEditorState') {
          return (requestedAgents?: RuntimeAgentId[]) =>
            transport.call('default-session-settings.get.request', {
              input: requestedAgents ? { requestedAgents } : {},
            })
        }

        if (key === 'setConversationInterests') {
          return (sessionIds: string[], timeoutMs?: number) =>
            transport.call('conversation.interests.request', { input: { sessionIds } }, timeoutMs)
        }

        if (key === 'readConversationImage') {
          return (input: Parameters<UtilityProcessClient['readConversationImage']>[0]) =>
            transport.readConversationImage(input)
        }

        if (key === 'chooseConversationImages') {
          return (sessionId: string, filePaths: string[]) => {
            const epoch = this.transportConnectionEpoch
            const batchState: RemoteBatchProbeState = {
              singleChunk: this.legacySingleChunkEpoch === epoch,
              batchConfirmed: this.appendBatchConfirmedEpoch === epoch,
            }
            const isEpochAlive = (): boolean =>
              !this.disposed &&
              this.activeTransport === transport &&
              this.transportConnectionEpoch === epoch
            return uploadLocalImageFiles(
              transport,
              sessionId,
              filePaths,
              batchState,
              isEpochAlive,
              () => {
                if (isEpochAlive()) this.legacySingleChunkEpoch = epoch
              },
              () => {
                if (isEpochAlive()) this.appendBatchConfirmedEpoch = epoch
              },
              (imageId) => {
                if (isEpochAlive()) {
                  this.recordSealedRemoteImage(sessionId, imageId, transport, epoch)
                }
              },
              (imageId) => {
                this.deleteRemoteImageSession(`${sessionId}:${imageId}`)
              },
            )
          }
        }

        if (key === 'writeConversationImage') {
          return (input: ImageWriteInput) => this.writeRemoteConversationImage(transport, input)
        }

        if (key === 'resolveCommentSource') {
          return (sessionId: string, commentId: string) =>
            transport.call('comment-source.resolve.request', {
              input: { sessionId, commentId },
            })
        }

        if (key === 'cancelSkillCatalog') {
          return (sessionId: string) =>
            transport.call('skills.cancel.request', { input: { sessionId } })
        }

        if (key === 'cancelSkillDocument') {
          return (requestId: string) =>
            transport.call('skill-document.cancel.request', { input: { requestId } })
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
      },
    })
  }

  dispose(): void {
    this.disposed = true
    this.activationEpoch += 1
    this.workspaceActivationEpoch += 1
    this.activeHostId = null
    this.pendingLocalReadinessInvalidation = false
    this.disposeTransport()
    this.unsubscribeLocalConversation()
    this.unsubscribeLocalCatalogPush()
    this.unsubscribeLocalRuntimePreparationInvalidated()
    this.conversationListeners.clear()
    this.catalogPushListeners.clear()
    this.remoteHostCatalogListeners.clear()
    this.emittedRemoteSessionSignatures.clear()
    this.runtimePreparationInvalidatedListeners.clear()
  }

  private isTransportReusable(transport: RemoteClientTransport): boolean {
    const state = transport.getState()
    return state === 'connected' || state === 'connecting' || state === 'reconnecting'
  }

  private resetToLocalSync(): void {
    const wasRemote = this.activeHostId !== null
    if (wasRemote) {
      this.workspaceActivationEpoch += 1
    }
    this.activeHostId = null
    this.disposeTransport()
    const snap = this.hostService.store.getSnapshot()
    this.hostService.setActiveHostContext({
      hostKey: 'local',
      kind: 'local',
      hostPlatform: snap.hostPlatform,
      connectionState: 'connected',
    })
    if (wasRemote) {
      this.onInterestsResyncNeeded?.()
      if (this.pendingLocalReadinessInvalidation) {
        this.pendingLocalReadinessInvalidation = false
        for (const listener of this.runtimePreparationInvalidatedListeners) {
          listener({})
        }
      }
    }
  }

  private openSingleTransport(
    target: RemoteAddedHost,
    relayUrl: string,
    relayToken: string | undefined,
    clientIdentity: ReturnType<RemoteHostService['store']['getSnapshot']>['identity'],
  ): RemoteClientTransport {
    this.disposeTransport()
    const transport = new RemoteClientTransport({
      host: target,
      relayUrl,
      relayToken,
      clientIdentity,
      recordDiagnostic: this.recordDiagnostic,
      onStateChange: (state, latencyMs) => {
        if (this.activeTransport !== transport) return
        if (state !== 'connected') {
          this.transportConnectionEpoch += 1
          this.legacySingleChunkEpoch = undefined
          this.appendBatchConfirmedEpoch = undefined
          this.clearAllRemoteImageSessions()
        }
        this.hostService.setTransportStatus({
          hostId: target.hostId,
          connectionState: state,
          ...(latencyMs !== undefined ? { latencyMs } : {}),
        })
        if (this.activeHostId === target.hostId) {
          this.pushRemoteContext(target, state, latencyMs)
        }
      },
      onConnected: () => {
        if (this.activeTransport !== transport) return
        if (this.activeHostId === target.hostId) {
          this.onInterestsResyncNeeded?.()
          this.scheduleRemoteReadinessInvalidation(transport, target.hostId, {})
        }
      },
      onConversationPatch: (patch, progress) => {
        if (this.activeTransport !== transport) return
        const signature = remoteSessionMetadataSignature(patch.session)
        const previousSignature = this.emittedRemoteSessionSignatures.get(patch.session.id)
        if (!progress || signature !== previousSignature) {
          this.emittedRemoteSessionSignatures.delete(patch.session.id)
          this.emittedRemoteSessionSignatures.set(patch.session.id, signature)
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
        if (this.activeHostId !== target.hostId) return
        for (const listener of this.conversationListeners) listener(patch, progress)
        const hardFailedRun = patch.runs.find(
          (run) =>
            run.status === 'failed' &&
            (run.failureKind === 'authentication_required' ||
              run.failureKind === 'runtime_incompatible' ||
              run.failureKind === 'agent_process_crash'),
        )
        if (hardFailedRun) {
          this.scheduleRemoteReadinessInvalidation(transport, target.hostId, {
            agentId: hardFailedRun.agentId,
          })
        }
      },
      onSessionCatalogPush: (event) => {
        if (this.activeTransport !== transport) return
        if (event.kind === 'session-deleted') {
          this.emittedRemoteSessionSignatures.delete(event.sessionId)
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
      onRuntimePreparationInvalidated: (event) => {
        this.scheduleRemoteReadinessInvalidation(transport, target.hostId, event)
      },
    })
    this.activeTransport = transport
    this.hostService.setTransportStatus({
      hostId: target.hostId,
      connectionState: transport.getState(),
      ...(transport.getLatencyMs() !== undefined ? { latencyMs: transport.getLatencyMs() } : {}),
    })
    return transport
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
  }

  private releaseExpiredOrEvictedImageSession(session: RemoteImageSession): void {
    if (session.phase === 'sealed') return
    if (
      this.disposed ||
      this.activeTransport !== session.transport ||
      this.transportConnectionEpoch !== session.connectionEpoch
    ) {
      return
    }
    void session.transport
      .call(
        'conversation.image.write.request',
        { input: { type: 'release', sessionId: session.sessionId, imageId: session.imageId } },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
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
    session.timer.unref()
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
  ): void {
    const key = `${sessionId}:${imageId}`
    this.deleteRemoteImageSession(key)
    this.evictOldestRemoteImageSessions()
    this.remoteImageSessions.set(key, {
      transport,
      connectionEpoch,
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
    const isEpochAlive = (): boolean =>
      !this.disposed &&
      this.activeTransport === transport &&
      this.transportConnectionEpoch === epoch

    if (!isEpochAlive()) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection changed.' },
      }
    }

    if (data.type === 'begin') {
      const res = await transport.call(
        'conversation.image.write.request',
        { input: data },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
      )
      const checked = parseImageWriteStateReply(res, 'Invalid remote image write reply.')
      if (!checked.ok) return checked
      if (!isEpochAlive()) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection changed.' },
        }
      }
      const key = `${data.sessionId}:${checked.value.imageId}`
      this.deleteRemoteImageSession(key)
      this.evictOldestRemoteImageSessions()
      const session: RemoteImageSession = {
        transport,
        connectionEpoch: epoch,
        sessionId: data.sessionId,
        imageId: checked.value.imageId,
        phase: 'uploading',
        startOffset: checked.value.offset,
        nextOffset: checked.value.offset,
        chunks: [],
      }
      this.remoteImageSessions.set(key, session)
      this.armRemoteImageSessionTimer(session, key)
      return checked
    }

    const bufferKey = `${data.sessionId}:${data.imageId}`
    const session = this.remoteImageSessions.get(bufferKey)
    const sessionMatchesEpoch = Boolean(
      session && session.transport === transport && session.connectionEpoch === epoch,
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
      )
      const checked = parseImageWriteStateReply(res, 'Invalid remote image write reply.')
      if (checked.ok || !isEpochAlive()) {
        if (this.remoteImageSessions.get(bufferKey) === session) {
          this.deleteRemoteImageSession(bufferKey)
        }
      } else {
        this.markRemoteImageSessionFailed(session, bufferKey)
      }
      return checked
    }

    if (!session || !sessionMatchesEpoch || session.phase !== 'uploading') {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Image upload session expired or host connection changed.',
        },
      }
    }

    const batchState: RemoteBatchProbeState = {
      singleChunk: this.legacySingleChunkEpoch === epoch,
      batchConfirmed: this.appendBatchConfirmedEpoch === epoch,
    }
    const markLegacy = (): void => {
      if (isEpochAlive()) this.legacySingleChunkEpoch = epoch
    }
    const markBatchConfirmed = (): void => {
      if (isEpochAlive()) this.appendBatchConfirmedEpoch = epoch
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
        batchState,
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
        markLegacy,
        markBatchConfirmed,
      )
      if (!flushed.ok) {
        this.markRemoteImageSessionFailed(session, bufferKey)
        return flushed
      }
      if (
        !isEpochAlive() ||
        this.remoteImageSessions.get(bufferKey) !== session ||
        session.phase !== 'uploading'
      ) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection changed.' },
        }
      }
      return flushed
    }

    if (data.type === 'seal') {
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
      )
      const checked = parseImageWriteStateReply(res, 'Invalid remote image write reply.')
      if (!checked.ok || !checked.value.ready) {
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

    if (session.chunks.length < remoteBatchLimitFor(batchState)) {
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

  private disposeTransport(): void {
    this.transportConnectionEpoch += 1
    this.legacySingleChunkEpoch = undefined
    this.appendBatchConfirmedEpoch = undefined
    this.clearAllRemoteImageSessions()
    if (this.remoteReadinessInvalidationTimer) {
      clearTimeout(this.remoteReadinessInvalidationTimer)
      this.remoteReadinessInvalidationTimer = undefined
    }
    this.pendingRemoteReadinessAgent = undefined
    this.emittedRemoteSessionSignatures.clear()
    const existing = this.activeTransport
    this.activeTransport = undefined
    existing?.dispose()
    if (existing) {
      this.hostService.setTransportStatus(undefined)
    }
  }

  private pushRemoteContext(
    host: RemoteAddedHost,
    connectionState: RemoteHostConnectionState,
    latencyMs: number | undefined,
  ): void {
    const next: RemoteActiveHostContext = {
      hostKey: `remote:${host.hostId}`,
      kind: 'remote',
      hostId: host.hostId,
      hostName: host.name,
      hostPlatform: host.platform,
      connectionState,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    }
    this.hostService.setActiveHostContext(next)
  }
}

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const IMAGE_UPLOAD_BUFFER_TTL_MS = 60_000
const IMAGE_UPLOAD_STEP_TIMEOUT_MS = 35_000
const IMAGE_UPLOAD_TOTAL_CEILING_MS = 180_000
const MAX_REMOTE_IMAGE_SESSIONS = 64
const REMOTE_IMAGE_UPLOAD_PROBE_CHUNKS = 2

interface RemoteImageSession {
  readonly transport: RemoteClientTransport
  readonly connectionEpoch: number
  readonly sessionId: string
  readonly imageId: string
  phase: 'uploading' | 'failed' | 'sealed'
  startOffset: number
  nextOffset: number
  readonly chunks: string[]
  timer?: ReturnType<typeof setTimeout> | undefined
}

interface RemoteBatchProbeState {
  singleChunk: boolean
  batchConfirmed: boolean
}

function remoteBatchLimitFor(state: RemoteBatchProbeState): number {
  if (state.singleChunk) return 1
  return state.batchConfirmed
    ? REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS
    : REMOTE_IMAGE_UPLOAD_PROBE_CHUNKS
}

function parseImageWriteStateReply(
  res: RpcResult<unknown>,
  fallbackMessage: string,
): RpcResult<ImageWriteState> {
  if (!res.ok) return res
  const checked = imageWriteStateSchema.safeParse(res.value)
  return checked.success
    ? { ok: true, value: checked.data }
    : { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: fallbackMessage } }
}

function decodedBase64ByteLength(base64: string): number {
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((len * 3) / 4) - padding)
}

async function flushSingleImageChunksSequentially(
  transport: RemoteClientTransport,
  sessionId: string,
  imageId: string,
  startOffset: number,
  chunks: readonly string[],
  stepTimeoutMs: number | (() => number),
): Promise<RpcResult<ImageWriteState>> {
  let cursor = startOffset
  let lastState: ImageWriteState | undefined
  const step = async (index: number): Promise<RpcResult<ImageWriteState>> => {
    if (index >= chunks.length) {
      return lastState
        ? { ok: true, value: lastState }
        : {
            ok: false,
            error: { code: 'VALIDATION', message: 'Empty image upload batch.' },
          }
    }
    const timeoutMs = typeof stepTimeoutMs === 'function' ? stepTimeoutMs() : stepTimeoutMs
    if (timeoutMs <= 0) {
      return {
        ok: false,
        error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
      }
    }
    const chunk = chunks[index]!
    const res = await transport.call(
      'conversation.image.write.request',
      { input: { type: 'append', sessionId, imageId, offset: cursor, data: chunk } },
      timeoutMs,
    )
    const checked = parseImageWriteStateReply(res, 'Couldn’t finish uploading this image.')
    if (!checked.ok) return checked
    const stepBytes = decodedBase64ByteLength(chunk)
    if (checked.value.offset !== cursor + stepBytes || checked.value.ready) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t finish uploading this image.' },
      }
    }
    cursor = checked.value.offset
    lastState = checked.value
    return step(index + 1)
  }
  return step(0)
}

async function flushImageChunks(
  transport: RemoteClientTransport,
  sessionId: string,
  imageId: string,
  startOffset: number,
  chunks: readonly string[],
  batchState: RemoteBatchProbeState,
  stepTimeoutMs: number | (() => number),
  onLegacyFallback?: () => void,
  onBatchConfirmed?: () => void,
): Promise<RpcResult<ImageWriteState>> {
  if (chunks.length === 0) {
    return { ok: false, error: { code: 'VALIDATION', message: 'Empty image upload batch.' } }
  }
  if (chunks.length === 1 || batchState.singleChunk) {
    return flushSingleImageChunksSequentially(
      transport,
      sessionId,
      imageId,
      startOffset,
      chunks,
      stepTimeoutMs,
    )
  }
  const timeoutMs = typeof stepTimeoutMs === 'function' ? stepTimeoutMs() : stepTimeoutMs
  if (timeoutMs <= 0) {
    return {
      ok: false,
      error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
    }
  }
  const res = await transport.call(
    'conversation.image.write.request',
    { input: { type: 'append_batch', sessionId, imageId, offset: startOffset, chunks } },
    timeoutMs,
  )
  if (!res.ok && res.error.code === 'VALIDATION') {
    batchState.singleChunk = true
    onLegacyFallback?.()
    return flushSingleImageChunksSequentially(
      transport,
      sessionId,
      imageId,
      startOffset,
      chunks,
      stepTimeoutMs,
    )
  }
  const checked = parseImageWriteStateReply(res, 'Couldn’t finish uploading this image.')
  if (!checked.ok) return checked
  const expectedBytes = chunks.reduce((sum, chunk) => sum + decodedBase64ByteLength(chunk), 0)
  if (checked.value.offset !== startOffset + expectedBytes || checked.value.ready) {
    return {
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t finish uploading this image.' },
    }
  }
  batchState.batchConfirmed = true
  onBatchConfirmed?.()
  return checked
}

async function uploadSingleLocalImage(
  transport: RemoteClientTransport,
  sessionId: string,
  filePath: string,
  batchState: RemoteBatchProbeState,
  isEpochAlive: () => boolean,
  onLegacyFallback: () => void,
  onBatchConfirmed: () => void,
  onSealedImage: (imageId: string) => void,
): Promise<RpcResult<ConversationImage>> {
  const ext = extname(filePath).toLowerCase()
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    return { ok: false, error: { code: 'VALIDATION', message: 'Use a PNG, JPEG, or WebP image.' } }
  }
  const deadlineAt = performance.now() + IMAGE_UPLOAD_TOTAL_CEILING_MS
  const nextStepTimeout = (): number =>
    Math.min(IMAGE_UPLOAD_STEP_TIMEOUT_MS, Math.ceil(deadlineAt - performance.now()))
  let timedOut = false
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let activeFileOp: Promise<unknown> | undefined
  let imageId: string | undefined

  const raceFileOp = async <T>(op: Promise<T>): Promise<RpcResult<T>> => {
    const remaining = nextStepTimeout()
    if (timedOut || remaining <= 0) {
      timedOut = true
      void op.catch(() => undefined)
      return {
        ok: false,
        error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    activeFileOp = op.catch(() => undefined)
    try {
      const winner = await Promise.race([
        op.then((value) => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remaining)
          timer.unref()
        }),
      ])
      if (winner.timedOut) {
        timedOut = true
        void op.catch(() => undefined)
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Image upload took too long. Try again.' },
        }
      }
      activeFileOp = undefined
      return { ok: true, value: winner.value }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const releaseIfStarted = async (): Promise<void> => {
    if (!imageId) return
    const id = imageId
    imageId = undefined
    if (!isEpochAlive()) return
    await transport
      .call(
        'conversation.image.write.request',
        { input: { type: 'release', sessionId, imageId: id } },
        IMAGE_UPLOAD_STEP_TIMEOUT_MS,
      )
      .catch(() => undefined)
  }
  try {
    const openPromise = open(filePath, 'r')
    void openPromise.then(
      (opened) => {
        if (timedOut) {
          void opened.close().catch(() => undefined)
        }
        return undefined
      },
      () => undefined,
    )
    const opened = await raceFileOp(openPromise)
    if (!opened.ok) return opened
    handle = opened.value
    const statRes = await raceFileOp(handle.stat())
    if (!statRes.ok) return statRes
    const stat = statRes.value
    if (!stat.isFile() || stat.size <= 0) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Selected image file is empty or unreadable.' },
      }
    }
    if (stat.size > IMAGE_ORIGINAL_WORK_BYTES) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'This image is too large to add. Choose a smaller image.',
        },
      }
    }
    const beginTimeout = nextStepTimeout()
    if (timedOut || beginTimeout <= 0 || !isEpochAlive()) {
      return {
        ok: false,
        error: {
          code: !isEpochAlive() ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
          message: !isEpochAlive()
            ? 'Remote host connection changed.'
            : 'Image upload took too long. Try again.',
        },
      }
    }
    const beginRes = await transport.call(
      'conversation.image.write.request',
      {
        input: {
          type: 'begin',
          sessionId,
          clientImageId: randomUUID(),
          name: basename(filePath) || 'image.png',
        },
      },
      beginTimeout,
    )
    const begun = parseImageWriteStateReply(beginRes, 'Couldn’t start adding this image.')
    if (!begun.ok) return begun
    if (begun.value.offset !== 0 || begun.value.ready) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t start adding this image.' },
      }
    }
    imageId = begun.value.imageId
    const buf = Buffer.allocUnsafe(Math.min(IMAGE_IO_BYTES, stat.size))
    const readBatchChunks = async (
      cursor: number,
      chunks: string[],
    ): Promise<RpcResult<{ readonly chunks: string[]; readonly nextOffset: number }>> => {
      const batchLimit = remoteBatchLimitFor(batchState)
      if (cursor >= stat.size || chunks.length >= batchLimit) {
        return { ok: true, value: { chunks, nextOffset: cursor } }
      }
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const toRead = Math.min(buf.length, stat.size - cursor)
      const readRes = await raceFileOp(handle!.read(buf, 0, toRead, cursor))
      if (!readRes.ok) return readRes
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const { bytesRead } = readRes.value
      if (bytesRead <= 0) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Image file changed while uploading.' },
        }
      }
      chunks.push(buf.subarray(0, bytesRead).toString('base64'))
      return readBatchChunks(cursor + bytesRead, chunks)
    }

    const sendNextBatch = async (offset: number): Promise<RpcResult<true>> => {
      if (offset >= stat.size) return { ok: true, value: true }
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const batchRead = await readBatchChunks(offset, [])
      if (!batchRead.ok) return batchRead
      if (timedOut || !isEpochAlive()) {
        return {
          ok: false,
          error: {
            code: timedOut ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
            message: timedOut
              ? 'Image upload took too long. Try again.'
              : 'Remote host connection changed.',
          },
        }
      }
      const { chunks, nextOffset } = batchRead.value
      const appendRes = await flushImageChunks(
        transport,
        sessionId,
        imageId!,
        offset,
        chunks,
        batchState,
        nextStepTimeout,
        onLegacyFallback,
        onBatchConfirmed,
      )
      if (!appendRes.ok) return appendRes
      if (appendRes.value.offset !== nextOffset || appendRes.value.ready) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t finish uploading this image.' },
        }
      }
      return sendNextBatch(nextOffset)
    }

    const appendedAll = await sendNextBatch(0)
    if (!appendedAll.ok) {
      await releaseIfStarted()
      return appendedAll
    }

    const sealTimeout = nextStepTimeout()
    if (timedOut || sealTimeout <= 0 || !isEpochAlive()) {
      await releaseIfStarted()
      return {
        ok: false,
        error: {
          code: !isEpochAlive() ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
          message: !isEpochAlive()
            ? 'Remote host connection changed.'
            : 'Image upload took too long. Try again.',
        },
      }
    }
    const sealRes = await transport.call(
      'conversation.image.write.request',
      { input: { type: 'seal', sessionId, imageId } },
      sealTimeout,
    )
    const sealed = parseImageWriteStateReply(sealRes, 'Couldn’t attach this image.')
    if (!sealed.ok) {
      await releaseIfStarted()
      return sealed
    }
    if (!sealed.value.ready || !sealed.value.image || sealed.value.image.id !== imageId) {
      await releaseIfStarted()
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t attach this image.' },
      }
    }
    const sealedImage = sealed.value.image
    imageId = undefined
    onSealedImage(sealedImage.id)
    return { ok: true, value: sealedImage }
  } catch (error) {
    await releaseIfStarted()
    return {
      ok: false,
      error: {
        code: 'VALIDATION',
        message: error instanceof Error ? error.message : 'Couldn’t read the selected image.',
      },
    }
  } finally {
    if (handle) {
      const closeHandle = () => handle!.close().catch(() => undefined)
      if (activeFileOp) {
        void activeFileOp.then(closeHandle, closeHandle)
      } else {
        await closeHandle()
      }
    }
  }
}

async function uploadLocalImageFiles(
  transport: RemoteClientTransport,
  sessionId: string,
  filePaths: readonly string[],
  batchState: RemoteBatchProbeState,
  isEpochAlive: () => boolean,
  onLegacyFallback: () => void,
  onBatchConfirmed: () => void,
  onSealedImage: (imageId: string) => void,
  onReleasedImage: (imageId: string) => void,
): Promise<RpcResult<ConversationImage[]>> {
  if (filePaths.length === 0) return { ok: true, value: [] }
  if (filePaths.length > REMOTE_HOST_MAX_UPLOAD_IMAGES) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION',
        message: `You can add at most ${String(REMOTE_HOST_MAX_UPLOAD_IMAGES)} images at once.`,
      },
    }
  }
  const uploaded: ConversationImage[] = []
  const runAt = async (index: number): Promise<RpcResult<ConversationImage[]>> => {
    if (index >= filePaths.length) return { ok: true, value: uploaded }
    const res = await uploadSingleLocalImage(
      transport,
      sessionId,
      filePaths[index]!,
      batchState,
      isEpochAlive,
      onLegacyFallback,
      onBatchConfirmed,
      onSealedImage,
    )
    if (!res.ok) {
      if (isEpochAlive()) {
        await Promise.all(
          uploaded.map(async (img) => {
            const rel = await transport
              .call(
                'conversation.image.write.request',
                { input: { type: 'release', sessionId, imageId: img.id } },
                IMAGE_UPLOAD_STEP_TIMEOUT_MS,
              )
              .catch(() => undefined)
            if (rel?.ok || !isEpochAlive()) {
              onReleasedImage(img.id)
            }
          }),
        )
      }
      return res
    }
    uploaded.push(res.value)
    return runAt(index + 1)
  }
  return runAt(0)
}
