import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename, extname } from 'node:path'

import type {
  CollaborationSession,
  ConversationImage,
  ConversationPatch,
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
} from '@pact/contracts'

import {
  isConfirmedHardRuntimeFailure,
  projectCatalogStateSchema,
  REMOTE_HOST_MAX_UPLOAD_IMAGES,
  runtimePreparationSchema,
  sessionCatalogPageSchema,
} from '@pact/contracts'
import {
  IMAGE_IO_BYTES,
  IMAGE_ORIGINAL_WORK_BYTES,
  imageWriteStateSchema,
} from '@pact/contracts/images'

import type { UtilityProcessClient } from '../../utility-process/client'
import type { RemoteHostService } from '../remote-host/remote-host-service'

import { RemoteClientTransport } from './remote-client-transport'

/** Sidebar local catalog queries and local-sidebar organization actions ALWAYS stay bound to local Utility. */
const ALWAYS_LOCAL_SIDEBAR_METHODS = new Set<string>([
  'getProjectCatalog',
  'getSessionCatalog',
  'getSessionPage',
  'getSessionGroups',
  'getSessionGroup',
  'getSessionMembership',
  'locateSessionNavigation',
  'setSessionPinned',
  'createSessionGroup',
  'updateSessionGroup',
  'moveSessionGroup',
  'dissolveSessionGroup',
  'setSessionGroup',
])

const UNSUPPORTED_REMOTELY_METHODS = new Set<string>([
  'addProjectDirectory',
  'archiveProject',
  'restoreProject',
  'updateRuntimeExecutablePath',
  'setRuntimeAgentEnabled',
  'resetRuntimeExecutablePath',
  'saveDefaultSessionSettings',
  'saveProjectSessionDefaults',
  'resetProjectSessionDefaults',
  'confirmDeleteSession',
  'prepareWorkspaceArchive',
  'readWorkspaceArchive',
  'cancelWorkspaceArchive',
  'createTerminal',
  'writeTerminalInput',
  'resizeTerminal',
  'closeTerminal',
  'ackTerminalOutput',
  'subscribeTerminal',
  'unsubscribeTerminal',
  'runProjectScript',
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
  readProjectContext: { rpc: 'project-context.read.request', wrapInput: true },
  listProjectWorktrees: { rpc: 'project-worktrees.list.request', wrapInput: true },
  getSessionCreationState: { rpc: 'session-creation.state.request', wrapInput: true },
  prepareSessionCreation: { rpc: 'session-creation.prepare.request', wrapInput: true },
  createSession: { rpc: 'session.create.request', wrapInput: true },
  renameSession: { rpc: 'session.rename.request', wrapInput: true },
  markSessionRead: { rpc: 'session.mark-read.request', wrapInput: true },
  archiveSession: { rpc: 'session.archive.request', wrapInput: true },
  restoreSession: { rpc: 'session.restore.request', wrapInput: true },
  setSessionSidebarHidden: { rpc: 'session-sidebar-hidden.set.request', wrapInput: true },
  getSessionSettings: { rpc: 'session-settings.get.request', wrapInput: true },
  saveSessionSettings: { rpc: 'session-settings.save.request', wrapInput: true },
  saveSessionPermission: { rpc: 'session-permission.save.request', wrapInput: true },
  saveSessionSpeed: { rpc: 'session-speed.save.request', wrapInput: true },
  forkSession: { rpc: 'session.fork.request', wrapInput: true },
  getConversation: { rpc: 'conversation.get.request', wrapInput: true },
  sendConversationMessage: { rpc: 'conversation.send.request', wrapInput: true },
  writeConversationInput: { rpc: 'conversation.input.request', wrapInput: true },
  writeConversationImage: { rpc: 'conversation.image.write.request', wrapInput: true },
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
    if (transport.getState() === 'connected') {
      this.onInterestsResyncNeeded?.()
    }
    return true
  }

  /**
   * Reads a remote host's project list, bounded paginated sessions (up to 64 projects / 256 sessions),
   * and sanitized agent readiness for rendering the sidebar's flat-peer `Remote control - <Name>` tree
   * without disturbing an active local workspace (`activeHostId === null`).
   */
  async readRemoteHostCatalog(hostId: string): Promise<RpcResult<RemoteHostCatalogSnapshot>> {
    if (this.disposed) {
      return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'Router disposed.' } }
    }
    const unlocked = this.hostService.store.ensureSecretsUnlocked()
    const snap = this.hostService.store.getSnapshot()
    const target = snap.addedHosts.find((h) => h.hostId === hostId)
    if (!target) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Remote device not found.' } }
    }
    if (!snap.relayUrl) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Relay server is not configured.' },
      }
    }
    if (!unlocked) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Remote credentials could not be unlocked.',
        },
      }
    }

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
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection was superseded.' },
        }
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
    if (!isStillCurrent()) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection was superseded.' },
      }
    }
    if (!projectsRes.ok) return projectsRes
    const parsedProjects = projectCatalogStateSchema.safeParse(projectsRes.value)
    if (!parsedProjects.success) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Invalid remote project catalog.' },
      }
    }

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
    const sessions: CollaborationSession[] = []
    const seenSessionIds = new Set<string>()
    const MAX_TOTAL_SESSIONS = 256
    const MAX_PAGES_PER_PROJECT = 8

    for (const project of projects) {
      if (sessions.length >= MAX_TOTAL_SESSIONS) break
      let cursor: SessionCatalogPage['nextCursor']
      let lastCursorKey: string | undefined
      for (let page = 0; page < MAX_PAGES_PER_PROJECT; page += 1) {
        if (!isStillCurrent()) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'Remote host connection was superseded.',
            },
          }
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded per-project cursor pagination.
        const pageRes = await expectedTransport.call('session-catalog.get.request', {
          input: cursor ? { projectId: project.id, cursor } : { projectId: project.id },
        })
        if (!isStillCurrent()) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'Remote host connection was superseded.',
            },
          }
        }
        if (!pageRes.ok) return pageRes
        const parsedPage = sessionCatalogPageSchema.safeParse(pageRes.value)
        if (!parsedPage.success) {
          return {
            ok: false,
            error: { code: 'RUNTIME_UNAVAILABLE', message: 'Invalid remote session catalog page.' },
          }
        }
        for (const item of parsedPage.data.sessions) {
          if (sessions.length >= MAX_TOTAL_SESSIONS) break
          if (!seenSessionIds.has(item.id)) {
            seenSessionIds.add(item.id)
            sessions.push(item)
          }
        }
        const nextCursor = parsedPage.data.nextCursor
        const nextCursorKey = nextCursor ? JSON.stringify(nextCursor) : undefined
        if (
          !nextCursor ||
          nextCursorKey === lastCursorKey ||
          sessions.length >= MAX_TOTAL_SESSIONS
        ) {
          break
        }
        cursor = nextCursor
        lastCursorKey = nextCursorKey
      }
    }

    if (!isStillCurrent()) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection was superseded.' },
      }
    }

    return {
      ok: true,
      value: {
        hostId: target.hostId,
        hostName: target.name,
        hostPlatform: target.platform,
        connectionState: expectedTransport.getState(),
        projects,
        sessions,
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

  private async readRemoteRuntimePreparation(
    hostId: string,
    forwardedInput?: Parameters<UtilityProcessClient['getRuntimePreparation']>[0],
  ): ReturnType<UtilityProcessClient['getRuntimePreparation']> {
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
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Remote host is not connected.',
          },
        }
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
    const expectedTransport = transport
    const result = await this.callRemoteRuntimePreparation(expectedTransport, forwardedInput)
    const stillCurrent =
      !this.disposed &&
      this.activeTransport === expectedTransport &&
      this.hostService.store.getSnapshot().addedHosts.some((h) => h.hostId === hostId)
    if (!stillCurrent) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection was superseded.' },
      }
    }
    return result
  }

  /**
   * Creates a narrow routed `UtilityProcessClient` proxy for workspace IPC handlers
   * (conversation, search, provider-usage, workspace diffs/files/sessions).
   * Permanently local modules receive `localUtility` directly and NEVER pass through this router.
   */
  createRoutedWorkspaceClient(): UtilityProcessClient {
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
              if (!targetHostKey.startsWith('remote:')) {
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

        // Local sidebar catalog queries ALWAYS run against local Utility so local projects/sessions
        // stay intact and usable even while a remote session is open or reconnecting.
        if (this.activeHostId === null || ALWAYS_LOCAL_SIDEBAR_METHODS.has(key)) {
          const val: unknown = Reflect.get(target, prop, receiver)
          return typeof val === 'function' ? val.bind(target) : val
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
          return (sessionId: string, filePaths: string[]) =>
            uploadLocalImageFiles(transport, sessionId, filePaths)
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

        const mapped = REMOTE_WORKSPACE_RPC_METHODS[key]
        if (mapped) {
          return (firstArg?: unknown) => {
            if (!mapped.wrapInput || firstArg === undefined) {
              return transport.call(mapped.rpc)
            }
            return transport.call(mapped.rpc, { input: firstArg })
          }
        }

        // Fail closed for any unrecognized non-whitelisted method while remote is active.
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
      onStateChange: (state, latencyMs) => {
        if (this.activeTransport !== transport) return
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

  private disposeTransport(): void {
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

async function uploadSingleLocalImage(
  transport: RemoteClientTransport,
  sessionId: string,
  filePath: string,
): Promise<RpcResult<ConversationImage>> {
  const ext = extname(filePath).toLowerCase()
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    return { ok: false, error: { code: 'VALIDATION', message: 'Use a PNG, JPEG, or WebP image.' } }
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let imageId: string | undefined
  const releaseIfStarted = async (): Promise<void> => {
    if (!imageId) return
    const id = imageId
    imageId = undefined
    await transport
      .call('conversation.image.write.request', {
        input: { type: 'release', sessionId, imageId: id },
      })
      .catch(() => undefined)
  }
  try {
    handle = await open(filePath, 'r')
    const stat = await handle.stat()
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
    const beginRes = await transport.call('conversation.image.write.request', {
      input: {
        type: 'begin',
        sessionId,
        clientImageId: randomUUID(),
        name: basename(filePath) || 'image.png',
      },
    })
    if (!beginRes.ok) return beginRes
    const begun = imageWriteStateSchema.safeParse(beginRes.value)
    if (!begun.success || begun.data.offset !== 0 || begun.data.ready) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t start adding this image.' },
      }
    }
    imageId = begun.data.imageId
    const buf = Buffer.allocUnsafe(Math.min(IMAGE_IO_BYTES, stat.size))

    const sendNextChunk = async (offset: number): Promise<RpcResult<true>> => {
      if (offset >= stat.size) return { ok: true, value: true }
      const toRead = Math.min(buf.length, stat.size - offset)
      const { bytesRead } = await handle!.read(buf, 0, toRead, offset)
      if (bytesRead <= 0) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Image file changed while uploading.' },
        }
      }
      const appendRes = await transport.call('conversation.image.write.request', {
        input: {
          type: 'append',
          sessionId,
          imageId: imageId!,
          offset,
          data: buf.subarray(0, bytesRead).toString('base64'),
        },
      })
      if (!appendRes.ok) return appendRes
      const appended = imageWriteStateSchema.safeParse(appendRes.value)
      if (!appended.success || appended.data.offset !== offset + bytesRead || appended.data.ready) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t finish uploading this image.' },
        }
      }
      return sendNextChunk(offset + bytesRead)
    }

    const appendedAll = await sendNextChunk(0)
    if (!appendedAll.ok) {
      await releaseIfStarted()
      return appendedAll
    }

    const sealRes = await transport.call('conversation.image.write.request', {
      input: { type: 'seal', sessionId, imageId },
    })
    if (!sealRes.ok) {
      await releaseIfStarted()
      return sealRes
    }
    const sealed = imageWriteStateSchema.safeParse(sealRes.value)
    if (
      !sealed.success ||
      !sealed.data.ready ||
      !sealed.data.image ||
      sealed.data.image.id !== imageId
    ) {
      await releaseIfStarted()
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Couldn’t attach this image.' },
      }
    }
    imageId = undefined
    return { ok: true, value: sealed.data.image }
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
    await handle?.close().catch(() => undefined)
  }
}

async function uploadLocalImageFiles(
  transport: RemoteClientTransport,
  sessionId: string,
  filePaths: readonly string[],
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
    const res = await uploadSingleLocalImage(transport, sessionId, filePaths[index]!)
    if (!res.ok) {
      await Promise.all(
        uploaded.map((img) =>
          transport
            .call('conversation.image.write.request', {
              input: { type: 'release', sessionId, imageId: img.id },
            })
            .catch(() => undefined),
        ),
      )
      return res
    }
    uploaded.push(res.value)
    return runAt(index + 1)
  }
  return runAt(0)
}
