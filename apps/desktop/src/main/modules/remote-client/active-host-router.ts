import type {
  CollaborationSession,
  ConversationPatch,
  ImageWriteInput,
  ImageWriteState,
  ProjectFileReadInput,
  ProjectImageReadInput,
  RemoteAddedHost,
  RemoteAllowedRpcMethod,
  RemoteHostCatalogEvent,
  RemoteHostCatalogSnapshot,
  RemoteProjectImageChunkInput,
  RemoteProjectImageChunkResult,
  RpcResult,
  RuntimeAgentId,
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
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import {
  isConfirmedHardRuntimeFailure,
  projectCatalogStateSchema,
  REMOTE_RPC_TIMEOUT_MS,
  remoteProjectImageChunkResultSchema,
  runtimePreparationSchema,
  sessionGroupPageSchema,
  sessionPageSchema,
  sessionSettingsEditorStateSchema,
} from '@pact/contracts'
import { imageWriteInputSchema, REMOTE_IMAGE_UPLOAD_BATCH_MAX_CHUNKS } from '@pact/contracts/images'

import type { UtilityProcessClient } from '../../utility-process/client'
import type { RemoteClientController, RemoteHostService } from '../remote-host/remote-host-service'
import type { WorkspaceRpcClient } from './workspace-rpc-client'

import { RemoteClientTransport } from './remote-client-transport'
import {
  decodedBase64ByteLength,
  flushImageChunks,
  IMAGE_UPLOAD_BUFFER_TTL_MS,
  IMAGE_UPLOAD_STEP_TIMEOUT_MS,
  MAX_REMOTE_IMAGE_SESSIONS,
  parseImageWriteStateReply,
  uploadLocalImageFiles,
  type RemoteImageSession,
} from './remote-image-upload'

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
  'setUniversalSkillEnabled',
  'approveUniversalSkill',
  'readSkillChangeProposal',
  'resolveSkillChangeProposal',
  'deleteUniversalSkill',
  'createBlankUniversalSkill',
  'inspectRemoteSkillUrl',
  'inspectLocalSkillDirectory',
  'readSkillImportReviewFile',
  'installReviewedSkill',
  'discardSkillImportReview',
  'pickAndInspectLocalSkillDirectory',
  'openGlobalSkillsFolder',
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
  saveSessionLeadModel: { rpc: 'session-lead-model.save.request', wrapInput: true },
  forkSession: { rpc: 'session.fork.request', wrapInput: true },
  getConversation: { rpc: 'conversation.get.request', wrapInput: true },
  sendConversationMessage: { rpc: 'conversation.send.request', wrapInput: true },
  writeConversationInput: { rpc: 'conversation.input.request', wrapInput: true },
  stopConversation: { rpc: 'conversation.stop.request', wrapInput: true },
  recoverOccupiedNativeContext: {
    rpc: 'conversation.recover-occupied-context.request',
    wrapInput: true,
  },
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
  listUniversalSkills: { rpc: 'universal-skills.list.request', wrapInput: true },
  readUniversalSkillPreview: { rpc: 'universal-skill-preview.read.request', wrapInput: true },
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
  searchConversationMentions: { rpc: 'workspace-search.conversations.request', wrapInput: true },
  readConversationMentionPreview: {
    rpc: 'workspace-search.conversation-preview.request',
    wrapInput: true,
  },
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
  inspectMainForWorktreePromotion: {
    rpc: 'session-worktree.inspect-main.request',
    wrapInput: true,
  },
  inspectWorktreeForExit: {
    rpc: 'session-worktree.inspect-exit.request',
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

const WORKSPACE_TRANSIENT_RPC_KEYS = new Set<string>([
  'writeConversationInput',
  'claimTerminalControl',
  'readUniversalSkillPreview',
  'readSkillDocument',
  'refreshProviderUsage',
])

const WORKSPACE_DEACTIVATE_TIMEOUT_MS = 5_000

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
  readonly onRemoteMediaInvalidated?: (() => void) | undefined
  readonly recordDiagnostic?: ((event: DiagnosticEvent) => void) | undefined
}

/**
 * Coordinates the V1 single remote peer transport and routes workspace-scoped RPCs cleanly
 * between `localUtilityClient` and `activeTransport`.
 *
 * Key invariants:
 * - Orthogonal ownership: `activeHostId` owns workspace focus (`null` = local, `hostId` = remote),
 *   while `activeTransport` owns the single V1 peer connection (Active Workspace OR Warm Standby).
 * - Returning to local (`activateHost(null)`) deactivates the remote workspace via
 *   `workspace.deactivate.request` while keeping a healthy transport in Warm Standby for live
 *   sidebar catalog updates and 0ms re-activation.
 * - Connecting to another remote host, explicit `disconnectHost` / `disconnectAll`, or Relay
 *   reconfiguration tears down the previous transport immediately.
 * - Monotonic `activationEpoch` prevents slow connects from overwriting a later switch back to local.
 * - Remote disconnects NEVER trigger `localUtilityClient.recoverSessionOrganization()`.
 * - Transport connect/reconnect & host switches trigger `onInterestsResyncNeeded` so `conversation.interests`
 *   are immediately restored on the remote Host or local Utility.
 */
export class ActiveHostRouter implements RemoteClientController {
  private readonly localUtility: UtilityProcessClient
  private readonly hostService: RemoteHostService
  private readonly onInterestsResyncNeeded: (() => void) | undefined
  private readonly onRemoteMediaInvalidated: (() => void) | undefined
  private readonly recordDiagnostic: ((event: DiagnosticEvent) => void) | undefined

  private activeTransport: RemoteClientTransport | undefined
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
  private readonly activeRemotePreviewAborts = new Map<string, AbortController>()
  private transportConnectionEpoch = 0
  private readonly runtimePreparationInvalidatedListeners = new Set<
    (event: RuntimePreparationInvalidatedEvent) => void
  >()
  private remoteReadinessInvalidationTimer: ReturnType<typeof setTimeout> | undefined
  private pendingRemoteReadinessAgent:
    | RuntimePreparationInvalidatedEvent['agentId']
    | 'all'
    | undefined
  private pendingStandbyReadinessInvalidation:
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
    this.onRemoteMediaInvalidated = options?.onRemoteMediaInvalidated
    this.recordDiagnostic = options?.recordDiagnostic
    this.hostService.attachClientController(this)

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
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host connection changed.' },
      }
    }
    const raw = await this.activeTransport.call(
      'project-image.chunk.request',
      { input },
      undefined,
      signal,
    )
    if (!raw.ok) return raw
    const parsed = remoteProjectImageChunkResultSchema.safeParse(raw.value)
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Remote host returned an invalid image chunk response.',
        },
      }
    }
    return { ok: true, value: parsed.data }
  }

  subscribeRemoteHostCatalog(listener: (event: RemoteHostCatalogEvent) => void): () => void {
    this.remoteHostCatalogListeners.add(listener)
    return () => {
      this.remoteHostCatalogListeners.delete(listener)
    }
  }

  /**
   * Unconditionally tears down any transport connected to `hostId` — whether it is the active
   * remote workspace OR a warm-standby / sidebar-browsing transport opened while on local workspace.
   */
  disconnectHost(hostId: string): void {
    if (this.disposed) return
    if (this.activeHostId === hostId) {
      this.disconnectAll()
      return
    }
    if (this.activeTransport?.host.hostId === hostId) {
      this.activationEpoch += 1
      this.disposeTransport()
    }
  }

  /**
   * Unconditionally returns workspace focus to local and disposes any active or warm-standby
   * remote transport (used on Relay reconfiguration/clear and explicit teardown).
   */
  disconnectAll(): void {
    if (this.disposed) return
    this.activationEpoch += 1
    this.disconnectAllSync()
  }

  /**
   * Switches the active workspace target (`null` = local computer, `hostId` = remote host).
   * Returning to local keeps a healthy transport in Warm Standby while releasing workspace leases;
   * switching to a different remote host disposes the previous transport first.
   * Returns `true` ONLY when activation completed for `hostId` without being superseded.
   */
  async activateHost(hostId: string | null): Promise<boolean> {
    if (this.disposed) return false
    const epoch = ++this.activationEpoch

    if (hostId === null) {
      this.deactivateWorkspaceToLocalSync()
      return true
    }

    const unlocked = this.hostService.store.ensureSecretsUnlocked()
    const snap = this.hostService.store.getSnapshot()
    if (!unlocked || !snap.relayUrl) {
      this.disconnectAllSync()
      return false
    }
    const target = snap.addedHosts.find((h) => h.hostId === hostId)
    if (!target) {
      if (this.activeTransport?.host.hostId === hostId) {
        this.disconnectAllSync()
      } else {
        this.deactivateWorkspaceToLocalSync()
      }
      return false
    }

    if (
      this.activeTransport &&
      this.activeTransport.host.hostId === hostId &&
      this.isTransportReusable(this.activeTransport)
    ) {
      if (this.activeHostId !== hostId) {
        this.resetWorkspaceClientState()
        this.workspaceActivationEpoch += 1
      }
      this.activeHostId = hostId
      this.hostService.setActiveWorkspaceHostId(hostId)
      if (this.pendingStandbyReadinessInvalidation !== undefined) {
        const pending = this.pendingStandbyReadinessInvalidation
        this.pendingStandbyReadinessInvalidation = undefined
        this.scheduleRemoteReadinessInvalidation(
          this.activeTransport,
          hostId,
          pending === 'all' ? {} : { agentId: pending },
        )
      }
      this.onInterestsResyncNeeded?.()
      return true
    }

    if (this.activeHostId !== hostId) {
      this.resetWorkspaceClientState()
      this.workspaceActivationEpoch += 1
    }
    this.activeHostId = hostId
    this.hostService.setActiveWorkspaceHostId(hostId, { suppressEmit: true })
    const transport = this.openSingleTransport(
      target,
      snap.relayUrl,
      snap.relayToken,
      snap.identity,
    )
    await transport.waitUntilConnected(8_000)
    if (
      epoch !== this.activationEpoch ||
      this.disposed ||
      this.activeTransport !== transport ||
      this.activeHostId !== hostId
    ) {
      return false
    }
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
    // cleanly reset active workspace back to local and dispose Host A before opening B.
    if (this.activeHostId !== null && this.activeHostId !== hostId) {
      this.activationEpoch += 1
      this.disconnectAllSync()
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
    const remoteRes = await transport.call(
      'runtime-preparation.get.request',
      forwardedInput ? { input: forwardedInput } : undefined,
    )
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
        this.disconnectAllSync()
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
    if (!hostId || !transport) {
      return unavailable('Remote host is not connected.')
    }
    const res = await transport.call('session-settings.get.request', { input })
    if (
      this.disposed ||
      this.activeHostId !== hostId ||
      this.workspaceActivationEpoch !== workspaceEpoch ||
      this.activeTransport !== transport
    ) {
      return superseded()
    }
    if (!res.ok) return res
    const parsedEditor = sessionSettingsEditorStateSchema.safeParse(res.value)
    return parsedEditor.success
      ? { ok: true, value: parsedEditor.data }
      : unavailable('Remote host returned an invalid response for session-settings.get.request.')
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

        if (key === 'readProjectFile' && this.activeHostId !== null) {
          return (input: ProjectFileReadInput) => this.callRemoteProjectFile(input)
        }

        if (key === 'readProjectImage' && this.activeHostId !== null) {
          return (input: ProjectImageReadInput) => this.callRemoteProjectImage(input)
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
            const workspaceSignal = WORKSPACE_TRANSIENT_RPC_KEYS.has(key)
              ? this.workspaceAbortController.signal
              : undefined
            if (!mapped.wrapInput || firstArg === undefined) {
              return transport.call(mapped.rpc, undefined, undefined, workspaceSignal)
            }
            return transport.call(mapped.rpc, { input: firstArg }, undefined, workspaceSignal)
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
            transport.call(
              'conversation.interests.request',
              { input: { sessionIds } },
              timeoutMs,
              this.workspaceAbortController.signal,
            )
        }

        if (key === 'readConversationImage') {
          return (input: Parameters<UtilityProcessClient['readConversationImage']>[0]) =>
            transport.readConversationImage(input)
        }

        if (key === 'chooseConversationImages') {
          return (sessionId: string, filePaths: string[]) => {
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
                this.deleteRemoteImageSession(`${sessionId}:${imageId}`)
              },
              signal,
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

        if (key === 'cancelProjectPreviewRead') {
          return (requestId: string) => {
            const controller = this.activeRemotePreviewAborts.get(requestId)
            if (controller) {
              this.activeRemotePreviewAborts.delete(requestId)
              controller.abort()
            }
            return transport.call('project-preview.cancel.request', { input: { requestId } })
          }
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
    this.workspaceAbortController.abort()
    this.activeHostId = null
    this.pendingLocalReadinessInvalidation = false
    this.pendingStandbyReadinessInvalidation = undefined
    this.hostService.attachClientController(undefined)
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

  private resetWorkspaceClientState(): void {
    this.workspaceAbortController.abort()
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

  private recordStandbyReadinessInvalidation(
    agentId?: RuntimePreparationInvalidatedEvent['agentId'] | 'all',
  ): void {
    const incoming: RuntimePreparationInvalidatedEvent['agentId'] | 'all' = agentId ?? 'all'
    if (this.pendingStandbyReadinessInvalidation === undefined) {
      this.pendingStandbyReadinessInvalidation = incoming
    } else if (this.pendingStandbyReadinessInvalidation !== incoming) {
      this.pendingStandbyReadinessInvalidation = 'all'
    }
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

  private deactivateWorkspaceToLocalSync(): void {
    const previousHostId = this.activeHostId
    const wasRemote = previousHostId !== null
    const transport = this.activeTransport
    const prevConnEpoch = this.transportConnectionEpoch

    this.resetWorkspaceClientState()
    if (wasRemote) {
      this.workspaceActivationEpoch += 1
    }
    this.activeHostId = null

    const unlocked = this.hostService.store.ensureSecretsUnlocked()
    const snap = this.hostService.store.getSnapshot()
    const canKeepStandby = Boolean(
      transport &&
      unlocked &&
      snap.relayUrl &&
      this.isTransportReusable(transport) &&
      snap.addedHosts.some((host) => host.hostId === transport.host.hostId),
    )

    if (!canKeepStandby) {
      this.disposeTransport(true)
      this.hostService.setActiveWorkspaceHostId(null)
    } else {
      this.hostService.setActiveWorkspaceHostId(null)
      if (
        wasRemote &&
        transport &&
        previousHostId === transport.host.hostId &&
        transport.getState() === 'connected'
      ) {
        void transport
          .call('workspace.deactivate.request', undefined, WORKSPACE_DEACTIVATE_TIMEOUT_MS)
          .catch((): RpcResult<never> => ({
            ok: false,
            error: { code: 'RUNTIME_UNAVAILABLE', message: 'Workspace deactivation failed.' },
          }))
          .then((res) => {
            if (
              !res.ok &&
              !this.disposed &&
              this.activeTransport === transport &&
              this.transportConnectionEpoch === prevConnEpoch &&
              transport.getState() === 'connected'
            ) {
              if (this.activeHostId === null) {
                this.disposeTransport()
              } else if (this.activeHostId === previousHostId) {
                const reUnlocked = this.hostService.store.ensureSecretsUnlocked()
                const reSnap = this.hostService.store.getSnapshot()
                const reTarget = reSnap.addedHosts.find((h) => h.hostId === previousHostId)
                if (!reUnlocked || !reSnap.relayUrl || !reTarget) {
                  this.disconnectAll()
                } else {
                  this.activationEpoch += 1
                  this.resetWorkspaceClientState()
                  this.workspaceActivationEpoch += 1
                  this.openSingleTransport(
                    reTarget,
                    reSnap.relayUrl,
                    reSnap.relayToken,
                    reSnap.identity,
                  )
                }
              }
            }
            return undefined
          })
      }
    }

    if (wasRemote) {
      this.flushLocalWorkspaceReactivation()
    }
  }

  private disconnectAllSync(): void {
    const wasRemote = this.activeHostId !== null
    this.resetWorkspaceClientState()
    if (wasRemote) {
      this.workspaceActivationEpoch += 1
    }
    this.activeHostId = null
    this.disposeTransport(true)
    this.hostService.setActiveWorkspaceHostId(null, { suppressEmit: true })
    this.hostService.setTransportStatus(undefined)
    if (wasRemote) {
      this.flushLocalWorkspaceReactivation()
    }
  }

  private openSingleTransport(
    target: RemoteAddedHost,
    relayUrl: string,
    relayToken: string | undefined,
    clientIdentity: ReturnType<RemoteHostService['store']['getSnapshot']>['identity'],
  ): RemoteClientTransport {
    this.disposeTransport(true)
    const configRevision = this.hostService.getConfigRevision()
    let hasConnectedOnce = false
    const transport = new RemoteClientTransport({
      host: target,
      relayUrl,
      relayToken,
      clientIdentity,
      recordDiagnostic: this.recordDiagnostic,
      onRelayControlError: (relayControlError) => {
        if (this.disposed || this.activeTransport !== transport) return
        this.hostService.setTransportStatus({
          hostId: target.hostId,
          connectionState: transport.getState(),
          ...(transport.getLatencyMs() !== undefined
            ? { latencyMs: transport.getLatencyMs() }
            : {}),
          relayControlError,
          configRevision,
        })
      },
      onStateChange: (state, latencyMs) => {
        if (this.activeTransport !== transport) return
        if (state !== 'connected') {
          this.transportConnectionEpoch += 1
          this.clearAllRemoteImageSessions()
        }
        if (this.activeHostId === null && state === 'disconnected') {
          this.disposeTransport()
          return
        }
        this.hostService.setTransportStatus({
          hostId: target.hostId,
          connectionState: state,
          ...(latencyMs !== undefined ? { latencyMs } : {}),
        })
      },
      onConnected: () => {
        if (this.activeTransport !== transport) return
        const isReconnect = hasConnectedOnce
        hasConnectedOnce = true
        if (this.activeHostId === target.hostId) {
          this.onInterestsResyncNeeded?.()
          this.scheduleRemoteReadinessInvalidation(transport, target.hostId, {})
        } else if (isReconnect) {
          this.recordStandbyReadinessInvalidation('all')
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
        const hardFailedRun = patch.runs.find(
          (run) =>
            run.status === 'failed' &&
            (run.failureKind === 'authentication_required' ||
              run.failureKind === 'runtime_incompatible' ||
              run.failureKind === 'agent_process_crash'),
        )
        if (this.activeHostId !== target.hostId) {
          if (hardFailedRun) {
            this.recordStandbyReadinessInvalidation(hardFailedRun.agentId)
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
        if (this.disposed || this.activeTransport !== transport) return
        if (this.activeHostId === target.hostId) {
          this.scheduleRemoteReadinessInvalidation(transport, target.hostId, event)
        } else {
          this.recordStandbyReadinessInvalidation(event.agentId ?? 'all')
        }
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
        signal,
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
        workspaceEpoch: wsEpoch,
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
        signal,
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
    if (!transport) return unavailable('Remote host is not connected.')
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
    if (!transport) return unavailable('Remote host is not connected.')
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

  private disposeTransport(suppressEmit = false): void {
    this.transportConnectionEpoch += 1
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
    this.pendingStandbyReadinessInvalidation = undefined
    this.emittedRemoteSessionSignatures.clear()
    const existing = this.activeTransport
    this.activeTransport = undefined
    existing?.dispose()
    if (existing) {
      this.hostService.setTransportStatus(undefined, { suppressEmit })
    }
  }
}
