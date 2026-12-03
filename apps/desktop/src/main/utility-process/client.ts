import { app, type MessagePortMain } from 'electron'
import { join } from 'node:path'

import {
  nativeAttentionPageSchema,
  nativeJumpListSuppressionResultSchema,
  NATIVE_METADATA_TIMEOUT_MS,
  nativePresenceSnapshotSchema,
  nativeQuitCancelledResultSchema,
  nativeQuitPreparationSchema,
  nativeSessionOpenedResultSchema,
  RELAY_CREDENTIAL_TIMEOUT_MS,
  sessionCatalogChangeSchema,
  SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  WORKSPACE_OPERATION_TIMEOUT_MS as WORKSPACE_UNDO_TIMEOUT_MS,
  type ActiveAgentPairInput,
  type CollaborationAction,
  type CollaborationActionInput,
  type CommentDraftRemoveInput,
  type CommentDraftSaveInput,
  type CommentSourceResolution,
  type ConversationGetInput,
  type ConversationImage,
  type ConversationInputState,
  type ConversationInputWrite,
  type ConversationPage,
  type ConversationPatch,
  type ConversationQueueActionInput,
  type ConversationQueueEnabledInput,
  type ConversationQueueReturnInput,
  type ConversationRetryInput,
  type ConversationSendInput,
  type ConversationStopInput,
  type CreateSessionGroupInput,
  type CreateSideChatInput,
  type CreateSideChatReceipt,
  type DefaultSessionSettingsEditorState,
  type DefaultSessionSettingsSaveInput,
  type DefaultSessionSettingsState,
  type DiscardEmptySideChatInput,
  type DiscardEmptySideChatResult,
  type DissolveSessionGroupInput,
  type ImageReadInput,
  type ImageReadPart,
  type ImageWriteInput,
  type ImageWriteState,
  type ListSideChatsInput,
  type ListSideChatsPage,
  type LocatedSessionNavigation,
  type LocateSessionNavigationInput,
  type MoveSessionGroupInput,
  type NativeAttentionPage,
  type NativeAttentionReadInput,
  type NativeContextRebuildInput,
  type NativeInputRead,
  type NativeInputRespond,
  type NativeInteractionDetails,
  type NativeJumpListSuppressionInput,
  type NativePermissionRespondInput,
  type NativePresenceSnapshot,
  type NativePresenceVersion,
  type NativeQuitOperationInput,
  type NativeSessionOpenInput,
  type NativeSessionResolveInput,
  type NativeSessionRow,
  type PeerProposalAcceptInput,
  type PeerProposalDismissInput,
  type PreparedInputContinue,
  type ProjectArchiveInput,
  type ProjectCatalogState,
  type ProjectContext,
  type ProjectContextInput,
  type ProjectDirectoryAddInput,
  type ProjectFile,
  type ProjectFileReadInput,
  type ProjectNameChange,
  type ProjectWorktreeListInput,
  type ProjectWorktreeOverview,
  type ProviderUsageCancelResult,
  type ProviderUsageReadInput,
  type ProviderUsageSnapshot,
  type ProviderUsageUtilityCancelInput,
  type ProviderUsageUtilityRefreshInput,
  type ReadSideChatReceiptInput,
  type RelayCredentialReceipt,
  type RelayCredentialRemove,
  type RelayCredentialReveal,
  type RelayCredentialRevealed,
  type RelayCredentialSave,
  type RelayCredentialStored,
  type RelayCredentialWrite,
  type RelayDecisionAnswer,
  type RelayDecisionReceipt,
  type RelayDecisionReceiptRead,
  type RpcResult,
  type RuntimeExecutablePathUpdate,
  type RuntimeHealth,
  type RuntimePreparation,
  type RuntimePreparationGetInput,
  type SchedulingActivityPage,
  type SchedulingActivityRead,
  type SchedulingSettings,
  type SchedulingSettingsSave,
  type SchedulingState,
  type SchedulingStateInput,
  type SessionArchiveInput,
  type SessionCatalogChange,
  type SessionCatalogPage,
  type SessionCatalogPageInput,
  type SessionCheckpointRestoreAndForkInput,
  type SessionCheckpointRestoreAndForkResult,
  type SessionCheckpointRestoreInput,
  type SessionCheckpointRestorePreview,
  type SessionCheckpointRestorePreviewInput,
  type SessionCheckpointRestoreResult,
  type SessionCheckpointsList,
  type SessionCheckpointsListInput,
  type SessionCreateInput,
  type SessionCreationPrepareInput,
  type SessionCreationState,
  type SessionCreationStateInput,
  type SessionDiffFileReadInput,
  type SessionDiffPage,
  type SessionDiffReadInput,
  type SessionForkInput,
  type SessionForkResult,
  type SessionGroupDetail,
  type SessionGroupDetailInput,
  type SessionGroupMutation,
  type SessionGroupPage,
  type SessionGroupPageInput,
  type SessionMarkReadInput,
  type SessionMembership,
  type SessionMembershipInput,
  type SessionNotificationEvent,
  type SessionPage,
  type SessionPageInput,
  type SessionPermissionSaveInput,
  type SessionRenameInput,
  type SessionSettingsEditorState,
  type SessionSettingsInput,
  type SessionSettingsSaveInput,
  type SessionSettingsSaveResult,
  type SessionSidebarHiddenInput,
  type SessionSpeedSaveInput,
  type SessionWorktreeBindInput,
  type SessionWorktreeMutationResult,
  type SessionWorktreeRecreateInput,
  type SetSessionGroupInput,
  type SideChatSyncMainInput,
  type SideChatSyncMainReceipt,
  type SkillCatalogPage,
  type SkillCatalogRead,
  type SkillDocument,
  type SkillDocumentRead,
  type TerminalCloseInput,
  type TerminalCloseResult,
  type TerminalCreateInput,
  type TerminalListInput,
  type TerminalListResult,
  type TerminalOutputEvent,
  type TerminalPortRevokedEvent,
  type TerminalResizeInput,
  type TerminalResizeResult,
  type TerminalSnapshotInput,
  type TerminalSnapshotResult,
  type TerminalStateEvent,
  type TerminalSummary,
  type TerminalVisibilityInput,
  type TerminalVisibilityResult,
  type TerminalWriteInput,
  type TerminalWriteResult,
  type UpdateSessionGroupInput,
  type UtilityResponse,
  type WorkspaceArchiveOperationInput,
  type WorkspaceArchivePrepareInput,
  type WorkspaceArchivePreview,
  type WorkspaceArchiveReceipt,
  type WorkspaceChangeFilePreview,
  type WorkspaceChangeFileReadInput,
  type WorkspaceChangesPage,
  type WorkspaceChangesReadInput,
  type WorkspaceChangesUndoInput,
  type WorkspaceSearchInput,
  type WorkspaceSearchResult,
  type WorktreeCommitInput,
  type WorktreeCommitResult,
  type WorktreeDeliveryInspectInput,
  type WorktreeDeliveryStatus,
  type WorktreeSquashMergeInput,
  type WorktreeSquashMergeResult,
  type WorktreeUndoMergeInput,
  type WorktreeUndoMergeResult,
} from '@pact/contracts'

import { HostReverseChannels } from './host-reverse-channels'
import {
  SessionOrganizationRecoveryState,
  type SessionGroupMutationRequest,
} from './session-organization-recovery'
import { TrackedTerminalMirror } from './tracked-terminal-mirror'
import {
  UtilityTransportCore,
  type NativeQuitPreparationAttempt,
  type UtilityProcessStartOptions,
  type UtilityRequestPayload,
  type UtilityTransportResult,
} from './transport-core'

export type {
  NativeQuitPreparationAttempt,
  UtilityProcessStartOptions,
  UtilityRequestPayload,
  UtilityTransportResult,
}

const RUNTIME_PREPARATION_TIMEOUT_MS = 30_000
const CONVERSATION_PREPARATION_IPC_TIMEOUT_MS = 40_000
// Send composes optional 15s advice with preparation (up to 38s for Antigravity) and transport margin.
const CONVERSATION_SEND_TIMEOUT_MS = 15_000 + CONVERSATION_PREPARATION_IPC_TIMEOUT_MS
// A sealed input may first use the existing bounded 10s complete body read.
const CONVERSATION_SEND_BODY_READ_MS = 10_000
const DEFAULT_SESSION_SETTINGS_TIMEOUT_MS = 45_000
const PROVIDER_USAGE_REFRESH_TIMEOUT_MS = 40_000
const SKILL_OPERATION_TIMEOUT_MS = 40_000
const WORKSPACE_OPERATION_TIMEOUT_MS = 5_000
const WORKSPACE_IPC_READ_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 5_000
const WORKSPACE_IPC_RESTORE_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 10_000
const WORKSPACE_IPC_RESTORE_AND_FORK_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 45_000
const WORKTREE_IPC_TIMEOUT_MS = SESSION_WORKTREE_OPERATION_TIMEOUT_MS + 10_000

const COLLABORATION_ACTION_TIMEOUT_MS: Record<CollaborationAction, number> = {
  execute: CONVERSATION_SEND_TIMEOUT_MS,
  review_plan: CONVERSATION_SEND_TIMEOUT_MS,
  review_code: CONVERSATION_SEND_TIMEOUT_MS,
  fix: CONVERSATION_SEND_TIMEOUT_MS,
  resume: CONVERSATION_SEND_TIMEOUT_MS,
  retry: CONVERSATION_SEND_TIMEOUT_MS,
  recover_plan: CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
  swap_code_roles: WORKSPACE_OPERATION_TIMEOUT_MS,
}

export interface UtilityProcessClient {
  readWorkspaceChanges(input: WorkspaceChangesReadInput): Promise<RpcResult<WorkspaceChangesPage>>
  readWorkspaceChangeFile(
    input: WorkspaceChangeFileReadInput,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  undoWorkspaceChanges(input: WorkspaceChangesUndoInput): Promise<RpcResult<ConversationPatch>>
  listSessionCheckpoints?(
    input: SessionCheckpointsListInput,
  ): Promise<RpcResult<SessionCheckpointsList>>
  previewSessionCheckpointRestore?(
    input: SessionCheckpointRestorePreviewInput,
  ): Promise<RpcResult<SessionCheckpointRestorePreview>>
  restoreSessionCheckpoint?(
    input: SessionCheckpointRestoreInput,
  ): Promise<RpcResult<SessionCheckpointRestoreResult>>
  restoreAndForkSessionCheckpoint?(
    input: SessionCheckpointRestoreAndForkInput,
  ): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>>
  readSessionDiff?(input: SessionDiffReadInput): Promise<RpcResult<SessionDiffPage>>
  readSessionDiffFile?(
    input: SessionDiffFileReadInput,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  listProjectWorktrees?(
    input: ProjectWorktreeListInput,
  ): Promise<RpcResult<ProjectWorktreeOverview>>
  bindSessionWorktree?(
    input: SessionWorktreeBindInput,
  ): Promise<RpcResult<SessionWorktreeMutationResult>>
  recreateSessionWorktree?(
    input: SessionWorktreeRecreateInput,
  ): Promise<RpcResult<SessionWorktreeMutationResult>>
  inspectWorktreeDelivery?(
    input: WorktreeDeliveryInspectInput,
  ): Promise<RpcResult<WorktreeDeliveryStatus>>
  commitWorktree?(input: WorktreeCommitInput): Promise<RpcResult<WorktreeCommitResult>>
  squashMergeWorktree?(
    input: WorktreeSquashMergeInput,
  ): Promise<RpcResult<WorktreeSquashMergeResult>>
  undoWorktreeMerge?(input: WorktreeUndoMergeInput): Promise<RpcResult<WorktreeUndoMergeResult>>

  getSchedulingState(input: SchedulingStateInput): Promise<RpcResult<SchedulingState>>
  getSchedulingSettings(): Promise<RpcResult<SchedulingSettings>>
  saveSchedulingSettings(input: SchedulingSettingsSave): Promise<RpcResult<SchedulingSettings>>
  /** Composes Main-side OS crypto with the durable Utility write. */
  saveRelayApiKey(input: RelayCredentialSave): Promise<RpcResult<RelayCredentialReceipt>>
  removeRelayApiKey(input: RelayCredentialRemove): Promise<RpcResult<RelayCredentialReceipt>>
  revealRelayApiKey(input: RelayCredentialReveal): Promise<RpcResult<RelayCredentialRevealed>>
  readRelayCredentialReceipt(nonce: string): Promise<RpcResult<RelayCredentialReceipt | null>>
  readSchedulingActivity(input: SchedulingActivityRead): Promise<RpcResult<SchedulingActivityPage>>
  subscribeSchedulingChanges(listener: () => void): () => void
  getNativePresence(): Promise<RpcResult<NativePresenceSnapshot>>
  readNativeAttention(input: NativeAttentionReadInput): Promise<RpcResult<NativeAttentionPage>>
  resolveNativeSession(input: NativeSessionResolveInput): Promise<RpcResult<SessionCatalogChange>>
  recordNativeSessionOpened(input: NativeSessionOpenInput): Promise<RpcResult<{ recorded: true }>>
  updateNativeJumpListSuppression(
    input: NativeJumpListSuppressionInput,
  ): Promise<RpcResult<{ updated: true }>>
  prepareNativeQuit(input: NativeQuitOperationInput): Promise<NativeQuitPreparationAttempt>
  cancelNativeQuit(
    input: NativeQuitOperationInput,
  ): Promise<RpcResult<{ operationId: string; cancelled: true }>>
  subscribeNativePresence(listener: (version: NativePresenceVersion) => void): () => void
  subscribeNativeQuitRecent(
    listener: (version: NativePresenceVersion, sessions: NativeSessionRow[]) => void,
  ): () => void
  prepareWorkspaceArchive(
    input: WorkspaceArchivePrepareInput,
  ): Promise<RpcResult<WorkspaceArchivePreview>>
  readWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>>
  cancelWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>>
  forkSession(input: SessionForkInput): Promise<RpcResult<SessionForkResult>>
  saveSessionPermission(input: SessionPermissionSaveInput): Promise<RpcResult<SessionCatalogChange>>
  saveSessionSpeed(input: SessionSpeedSaveInput): Promise<RpcResult<SessionCatalogChange>>
  readNativeInput(input: NativeInputRead): Promise<RpcResult<NativeInteractionDetails>>
  respondNativeInput(input: NativeInputRespond): Promise<RpcResult<ConversationPatch>>
  confirmNativeInputURL(input: NativeInputRead): Promise<RpcResult<ConversationPatch>>
  respondNativePermission(
    input: NativePermissionRespondInput,
  ): Promise<RpcResult<ConversationPatch>>
  start(options: UtilityProcessStartOptions): void
  /** Wait for this child to install its request handler; never restarts it. */
  waitUntilReady(): Promise<RpcResult<{ ready: true }>>
  getHealth(): Promise<RpcResult<RuntimeHealth>>
  getRuntimePreparation(input?: RuntimePreparationGetInput): Promise<RpcResult<RuntimePreparation>>
  updateRuntimeExecutablePath(
    input: RuntimeExecutablePathUpdate,
  ): Promise<RpcResult<RuntimePreparation>>
  getDefaultSessionSettingsEditorState(
    activePair?: ActiveAgentPairInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>>
  saveDefaultSessionSettings(
    input: DefaultSessionSettingsSaveInput,
  ): Promise<RpcResult<DefaultSessionSettingsState>>
  getProviderUsage(input: ProviderUsageReadInput): Promise<RpcResult<ProviderUsageSnapshot>>
  refreshProviderUsage(
    input: ProviderUsageUtilityRefreshInput,
  ): Promise<RpcResult<ProviderUsageSnapshot>>
  cancelProviderUsage(
    input: ProviderUsageUtilityCancelInput,
  ): Promise<RpcResult<ProviderUsageCancelResult>>
  releaseProviderUsageOwner(ownerId: string): Promise<RpcResult<{ ready: true }>>
  getProjectCatalog(): Promise<RpcResult<ProjectCatalogState>>
  readProjectContext(input: ProjectContextInput): Promise<RpcResult<ProjectContext>>
  addProjectDirectory(input: ProjectDirectoryAddInput): Promise<RpcResult<ProjectCatalogState>>
  archiveProject(input: ProjectArchiveInput): Promise<RpcResult<ProjectCatalogState>>
  restoreProject(input: ProjectArchiveInput): Promise<RpcResult<ProjectCatalogState>>
  renameProject(input: ProjectNameChange): Promise<RpcResult<ProjectNameChange>>
  getSessionCatalog(input: SessionCatalogPageInput): Promise<RpcResult<SessionCatalogPage>>
  getSessionPage(input: SessionPageInput): Promise<RpcResult<SessionPage>>
  getSessionGroups(input: SessionGroupPageInput): Promise<RpcResult<SessionGroupPage>>
  getSessionGroup(input: SessionGroupDetailInput): Promise<RpcResult<SessionGroupDetail>>
  getSessionMembership(input: SessionMembershipInput): Promise<RpcResult<SessionMembership>>
  locateSessionNavigation(
    input: LocateSessionNavigationInput,
  ): Promise<RpcResult<LocatedSessionNavigation>>
  recoverSessionOrganization(): Promise<RpcResult<{ ready: true }>>
  getSessionCreationState(
    input: SessionCreationStateInput,
  ): Promise<RpcResult<SessionCreationState>>
  createSessionGroup(input: CreateSessionGroupInput): Promise<RpcResult<SessionGroupMutation>>
  updateSessionGroup(input: UpdateSessionGroupInput): Promise<RpcResult<SessionGroupMutation>>
  moveSessionGroup(input: MoveSessionGroupInput): Promise<RpcResult<SessionGroupMutation>>
  dissolveSessionGroup(input: DissolveSessionGroupInput): Promise<RpcResult<SessionGroupMutation>>
  setSessionGroup(input: SetSessionGroupInput): Promise<RpcResult<SessionGroupMutation>>
  prepareSessionCreation(
    input: SessionCreationPrepareInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>>
  createSession(input: SessionCreateInput): Promise<RpcResult<SessionCatalogChange>>
  renameSession(input: SessionRenameInput): Promise<RpcResult<SessionCatalogChange>>
  markSessionRead(input: SessionMarkReadInput): Promise<RpcResult<SessionCatalogChange>>
  archiveSession(input: SessionArchiveInput): Promise<RpcResult<SessionCatalogChange>>
  restoreSession(input: SessionArchiveInput): Promise<RpcResult<SessionCatalogChange>>
  setSessionSidebarHidden(
    input: SessionSidebarHiddenInput,
  ): Promise<RpcResult<SessionCatalogChange>>
  getSessionSettings(input: SessionSettingsInput): Promise<RpcResult<SessionSettingsEditorState>>
  saveSessionSettings(
    input: SessionSettingsSaveInput,
  ): Promise<RpcResult<SessionSettingsSaveResult>>
  cancelSkillCatalog(sessionId: string): Promise<RpcResult<{ ready: true }>>
  readSkillDocument(input: SkillDocumentRead): Promise<RpcResult<SkillDocument>>
  cancelSkillDocument(requestId: string): Promise<RpcResult<{ ready: true }>>
  readSkillCatalog(input: SkillCatalogRead): Promise<RpcResult<SkillCatalogPage>>
  actOnCollaboration(input: CollaborationActionInput): Promise<RpcResult<ConversationPatch>>
  answerRelayDecision(input: RelayDecisionAnswer): Promise<RpcResult<RelayDecisionReceipt>>
  continuePreparedConversationInput(
    input: PreparedInputContinue,
  ): Promise<RpcResult<ConversationPatch>>
  getRelayDecisionReceipt(input: RelayDecisionReceiptRead): Promise<RpcResult<RelayDecisionReceipt>>
  getConversation(input: ConversationGetInput): Promise<RpcResult<ConversationPage>>
  writeConversationImage(
    input: ImageWriteInput,
    ownerKey: string,
  ): Promise<RpcResult<ImageWriteState>>
  chooseConversationImages(
    sessionId: string,
    paths: string[],
    ownerKey: string,
  ): Promise<RpcResult<ConversationImage[]>>
  readConversationImage(input: ImageReadInput, ownerKey: string): Promise<RpcResult<ImageReadPart>>
  writeConversationInput(
    input: ConversationInputWrite,
    ownerKey: string,
  ): Promise<RpcResult<ConversationInputState>>
  releaseConversationInputs(ownerKey: string): Promise<RpcResult<{ ready: true }>>
  sendConversationMessage(
    input: ConversationSendInput,
    ownerKey?: string,
  ): Promise<RpcResult<ConversationPatch>>
  stopConversation(input: ConversationStopInput): Promise<RpcResult<ConversationPatch>>
  steerQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>>
  returnQueuedConversationMessage(
    input: ConversationQueueReturnInput,
  ): Promise<RpcResult<ConversationPatch>>
  removeQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>>
  resumeConversationQueue(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>>
  setConversationQueueEnabled(
    input: ConversationQueueEnabledInput,
  ): Promise<RpcResult<ConversationPatch>>
  acceptPeerProposal(input: PeerProposalAcceptInput): Promise<RpcResult<ConversationPatch>>
  dismissPeerProposal(input: PeerProposalDismissInput): Promise<RpcResult<ConversationPatch>>
  saveCommentDraft(input: CommentDraftSaveInput): Promise<RpcResult<ConversationPatch>>
  removeCommentDraft(input: CommentDraftRemoveInput): Promise<RpcResult<ConversationPatch>>
  resolveCommentSource(
    sessionId: string,
    commentId: string,
  ): Promise<RpcResult<CommentSourceResolution>>
  retryConversationRun(input: ConversationRetryInput): Promise<RpcResult<ConversationPatch>>
  rebuildNativeContext(input: NativeContextRebuildInput): Promise<RpcResult<ConversationPatch>>
  setConversationInterests(
    sessionIds: string[],
    timeoutMs?: number,
  ): Promise<RpcResult<{ ready: true }>>
  createSideChat(input: CreateSideChatInput): Promise<RpcResult<CreateSideChatReceipt>>
  readCreateSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<CreateSideChatReceipt | null>>
  listSideChats(input: ListSideChatsInput): Promise<RpcResult<ListSideChatsPage>>
  discardEmptySideChat(
    input: DiscardEmptySideChatInput,
  ): Promise<RpcResult<DiscardEmptySideChatResult>>
  syncSideChatToMain(
    input: SideChatSyncMainInput,
    ownerKey?: string,
  ): Promise<RpcResult<SideChatSyncMainReceipt>>
  readSyncSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<SideChatSyncMainReceipt | null>>
  subscribeConversation(listener: (patch: ConversationPatch, progress: boolean) => void): () => void
  subscribeSessionNotifications?(listener: (event: SessionNotificationEvent) => void): () => void
  readProjectFile(input: ProjectFileReadInput): Promise<RpcResult<ProjectFile>>
  listTerminals(input: TerminalListInput): Promise<RpcResult<TerminalListResult>>
  createTerminal(input: TerminalCreateInput): Promise<RpcResult<TerminalSummary>>
  setTerminalVisibility(
    input: TerminalVisibilityInput,
  ): Promise<RpcResult<TerminalVisibilityResult>>
  releaseProjectTerminalViews(projectId: string): Promise<RpcResult<{ released: true }>>
  writeTerminal(input: TerminalWriteInput): Promise<RpcResult<TerminalWriteResult>>
  resizeTerminal(input: TerminalResizeInput): Promise<RpcResult<TerminalResizeResult>>
  closeTerminal(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>>
  readTerminalSnapshot(input: TerminalSnapshotInput): Promise<RpcResult<TerminalSnapshotResult>>
  subscribeTerminalOutput(listener: (event: TerminalOutputEvent) => void): () => void
  subscribeTerminalState(listener: (event: TerminalStateEvent) => void): () => void
  subscribeTerminalPortRevoked?(listener: (event: TerminalPortRevokedEvent) => void): () => void
  subscribeUtilityExit?(listener: () => void): () => void
  attachTerminalSubscriptionPort?(
    input: { subscriptionId: string; terminalId: string },
    port: MessagePortMain,
  ): Promise<RpcResult<{ attached: true }>>
  detachTerminalSubscriptionPort?(input: {
    subscriptionId: string
    terminalId: string
    rendererRetained?: boolean | undefined
  }): boolean
  getTrackedTerminal?(terminalId: string): TerminalSummary | undefined
  trackedOpenTerminalCount?(): number
  request(
    request: UtilityRequestPayload,
    expectedResponseType: UtilityResponse['type'],
    timeoutMs?: number,
  ): Promise<UtilityTransportResult>
  dispose(): void
  isRunning(): boolean
  shutdown(): Promise<
    RpcResult<{
      flushed: true
      unconfirmedTerminals?: number | undefined
    }>
  >
  searchWorkspace(input: WorkspaceSearchInput): Promise<RpcResult<WorkspaceSearchResult>>
  settlement(): Promise<void>
}

class ElectronUtilityProcessClient implements UtilityProcessClient {
  private readonly utilityScriptPath = join(__dirname, 'utility/index.js')
  private readonly reverseChannels = new HostReverseChannels(this.utilityScriptPath, app.isPackaged)
  private readonly terminalMirror = new TrackedTerminalMirror()
  private readonly organizationRecovery = new SessionOrganizationRecoveryState()
  private readonly transport = new UtilityTransportCore({
    utilityScriptPath: this.utilityScriptPath,
    reverseChannels: this.reverseChannels,
    terminalMirror: this.terminalMirror,
  })

  // ── Lifecycle & Raw Transport ───────────────────────────────────────────
  start(options: UtilityProcessStartOptions): void {
    this.transport.start(options)
  }
  waitUntilReady(): Promise<RpcResult<{ ready: true }>> {
    return this.transport.waitUntilReady()
  }
  getHealth(): Promise<RpcResult<RuntimeHealth>> {
    return this.transport.getHealth()
  }
  request(
    payload: UtilityRequestPayload,
    expectedResponseType: UtilityResponse['type'],
    timeoutMs?: number,
  ): Promise<UtilityTransportResult> {
    return this.transport.request(payload, expectedResponseType, timeoutMs)
  }
  isRunning(): boolean {
    return this.transport.isRunning()
  }
  shutdown(): Promise<RpcResult<{ flushed: true; unconfirmedTerminals?: number | undefined }>> {
    return this.transport.shutdown()
  }
  settlement(): Promise<void> {
    return this.transport.settlement()
  }
  dispose(): void {
    this.transport.dispose()
  }

  // ── Native Presence, Quit & Subscriptions ───────────────────────────────
  getNativePresence(): Promise<RpcResult<NativePresenceSnapshot>> {
    return this.transport.callNative(
      { type: 'native-presence.read.request' },
      'native-presence.read.response',
      nativePresenceSnapshotSchema,
    )
  }
  readNativeAttention(input: NativeAttentionReadInput): Promise<RpcResult<NativeAttentionPage>> {
    return this.transport.callNative(
      { type: 'native-attention.read.request', input },
      'native-attention.read.response',
      nativeAttentionPageSchema,
    )
  }
  resolveNativeSession(input: NativeSessionResolveInput): Promise<RpcResult<SessionCatalogChange>> {
    return this.transport.callNative(
      { type: 'native-session.resolve.request', input },
      'native-session.resolve.response',
      sessionCatalogChangeSchema,
    )
  }
  recordNativeSessionOpened(input: NativeSessionOpenInput): Promise<RpcResult<{ recorded: true }>> {
    return this.transport.callNative(
      { type: 'native-session.opened.request', input },
      'native-session.opened.response',
      nativeSessionOpenedResultSchema,
    )
  }
  updateNativeJumpListSuppression(
    input: NativeJumpListSuppressionInput,
  ): Promise<RpcResult<{ updated: true }>> {
    return this.transport.callNative(
      { type: 'native-jump-list.suppression.request', input },
      'native-jump-list.suppression.response',
      nativeJumpListSuppressionResultSchema,
    )
  }
  async prepareNativeQuit(input: NativeQuitOperationInput): Promise<NativeQuitPreparationAttempt> {
    if (!this.transport.isReady()) {
      return {
        kind: 'not-sent',
        error: UtilityTransportCore.unavailable('Pact background service is not ready to exit.'),
      }
    }
    const result = await this.transport.request(
      { type: 'native-quit.prepare.request', input },
      'native-quit.prepare.response',
      NATIVE_METADATA_TIMEOUT_MS,
    )
    return result.kind === 'not-sent'
      ? result
      : {
          kind: 'attempted',
          result: UtilityTransportCore.toNativeResult(
            result,
            'native-quit.prepare.response',
            nativeQuitPreparationSchema,
          ),
        }
  }
  cancelNativeQuit(
    input: NativeQuitOperationInput,
  ): Promise<RpcResult<{ operationId: string; cancelled: true }>> {
    return this.transport.callNative(
      { type: 'native-quit.cancel.request', input },
      'native-quit.cancel.response',
      nativeQuitCancelledResultSchema,
    )
  }
  subscribeNativePresence(listener: (version: NativePresenceVersion) => void): () => void {
    return this.transport.subscribeNativePresence(listener)
  }
  subscribeNativeQuitRecent(
    listener: (version: NativePresenceVersion, sessions: NativeSessionRow[]) => void,
  ): () => void {
    return this.transport.subscribeNativeQuitRecent(listener)
  }
  subscribeSchedulingChanges(listener: () => void): () => void {
    return this.transport.subscribeSchedulingChanges(listener)
  }
  subscribeConversation(
    listener: (patch: ConversationPatch, progress: boolean) => void,
  ): () => void {
    return this.transport.subscribeConversation(listener)
  }
  subscribeSessionNotifications(listener: (event: SessionNotificationEvent) => void): () => void {
    return this.transport.subscribeSessionNotifications(listener)
  }
  subscribeTerminalOutput(listener: (event: TerminalOutputEvent) => void): () => void {
    return this.transport.subscribeTerminalOutput(listener)
  }
  subscribeTerminalState(listener: (event: TerminalStateEvent) => void): () => void {
    return this.transport.subscribeTerminalState(listener)
  }
  subscribeTerminalPortRevoked(listener: (event: TerminalPortRevokedEvent) => void): () => void {
    return this.transport.subscribeTerminalPortRevoked(listener)
  }
  subscribeUtilityExit(listener: () => void): () => void {
    return this.transport.subscribeUtilityExit(listener)
  }
  attachTerminalSubscriptionPort(
    input: { subscriptionId: string; terminalId: string },
    port: MessagePortMain,
  ): Promise<RpcResult<{ attached: true }>> {
    return this.transport.attachTerminalSubscriptionPort(input, port)
  }
  detachTerminalSubscriptionPort(input: {
    subscriptionId: string
    terminalId: string
    rendererRetained?: boolean | undefined
  }): boolean {
    return this.transport.detachTerminalSubscriptionPort(input)
  }

  // ── Runtime Preparation, Default Settings & Provider Usage ──────────────
  async getRuntimePreparation(
    input?: RuntimePreparationGetInput,
  ): Promise<RpcResult<RuntimePreparation>> {
    return ElectronUtilityProcessClient.toRuntimePreparationResult(
      await this.transport.request(
        {
          type: 'runtime-preparation.get.request',
          ...(input !== undefined ? { input } : {}),
        },
        'runtime-preparation.response',
        RUNTIME_PREPARATION_TIMEOUT_MS,
      ),
    )
  }
  async updateRuntimeExecutablePath(
    input: RuntimeExecutablePathUpdate,
  ): Promise<RpcResult<RuntimePreparation>> {
    return ElectronUtilityProcessClient.toRuntimePreparationResult(
      await this.transport.request(
        { type: 'runtime-preparation.path.update.request', input },
        'runtime-preparation.response',
        RUNTIME_PREPARATION_TIMEOUT_MS,
      ),
    )
  }
  getDefaultSessionSettingsEditorState(
    activePair?: ActiveAgentPairInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return this.transport.callResult(
      {
        type: 'default-session-settings.get.request',
        ...(activePair ? { input: { activePair } } : {}),
      },
      'default-session-settings.get.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      'Unexpected settings response.',
    )
  }
  saveDefaultSessionSettings(
    input: DefaultSessionSettingsSaveInput,
  ): Promise<RpcResult<DefaultSessionSettingsState>> {
    return this.transport.callResult(
      { type: 'default-session-settings.save.request', input },
      'default-session-settings.save.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      'Unexpected save response.',
    )
  }
  getProviderUsage(input: ProviderUsageReadInput): Promise<RpcResult<ProviderUsageSnapshot>> {
    return this.transport.callResult(
      { type: 'provider-usage.get.request', input },
      'provider-usage.snapshot.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected usage response.',
    )
  }
  refreshProviderUsage(
    input: ProviderUsageUtilityRefreshInput,
  ): Promise<RpcResult<ProviderUsageSnapshot>> {
    return this.transport.callResult(
      { type: 'provider-usage.refresh.request', input },
      'provider-usage.snapshot.response',
      PROVIDER_USAGE_REFRESH_TIMEOUT_MS,
      'Unexpected usage refresh response.',
    )
  }
  cancelProviderUsage(
    input: ProviderUsageUtilityCancelInput,
  ): Promise<RpcResult<ProviderUsageCancelResult>> {
    return this.transport.callResult(
      { type: 'provider-usage.cancel.request', input },
      'provider-usage.cancel.response',
      WORKSPACE_OPERATION_TIMEOUT_MS + 1_000,
      'Unexpected usage cancel response.',
    )
  }
  releaseProviderUsageOwner(ownerId: string): Promise<RpcResult<{ ready: true }>> {
    return this.transport.callResult(
      { type: 'provider-usage.release-owner.request', input: { ownerId } },
      'provider-usage.release-owner.response',
      WORKSPACE_OPERATION_TIMEOUT_MS + 1_000,
      'Unexpected usage cleanup response.',
    )
  }

  // ── Scheduling & Relay Credentials ──────────────────────────────────────
  getSchedulingState(input: SchedulingStateInput): Promise<RpcResult<SchedulingState>> {
    return this.transport.callResult(
      { type: 'scheduling.state.get.request', input },
      'scheduling.state.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected scheduling state response.',
    )
  }
  getSchedulingSettings(): Promise<RpcResult<SchedulingSettings>> {
    return this.transport.callResult(
      { type: 'scheduling.settings.get.request' },
      'scheduling.settings.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected scheduling settings response.',
    )
  }
  saveSchedulingSettings(input: SchedulingSettingsSave): Promise<RpcResult<SchedulingSettings>> {
    return this.transport.callResult(
      { type: 'scheduling.settings.save.request', input },
      'scheduling.settings.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected scheduling settings response.',
    )
  }
  readSchedulingActivity(
    input: SchedulingActivityRead,
  ): Promise<RpcResult<SchedulingActivityPage>> {
    return this.transport.callResult(
      { type: 'scheduling.activity.read.request', input },
      'scheduling.activity.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected scheduling activity response.',
    )
  }
  saveRelayApiKey(input: RelayCredentialSave): Promise<RpcResult<RelayCredentialReceipt>> {
    const target = this.transport.getActiveChild()
    if (!target) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      })
    }
    return this.reverseChannels.saveRelayApiKey(input, {
      source: target,
      isCurrent: () => this.transport.isActiveChild(target),
      write: (encrypted) => this.writeRelayCredential(encrypted),
    })
  }
  removeRelayApiKey(input: RelayCredentialRemove): Promise<RpcResult<RelayCredentialReceipt>> {
    return this.writeRelayCredential({
      operation: 'remove',
      nonce: input.nonce,
      expectedRevision: input.expectedRevision,
      deadlineAt: Math.min(input.deadlineAt, Date.now() + RELAY_CREDENTIAL_TIMEOUT_MS),
    })
  }
  revealRelayApiKey(input: RelayCredentialReveal): Promise<RpcResult<RelayCredentialRevealed>> {
    const target = this.transport.getActiveChild()
    if (!target) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      })
    }
    return this.reverseChannels.revealRelayApiKey(input, {
      source: target,
      isCurrent: () => this.transport.isActiveChild(target),
      read: (request) => this.readRelayCredential(request),
    })
  }
  readRelayCredentialReceipt(nonce: string): Promise<RpcResult<RelayCredentialReceipt | null>> {
    return this.transport.callResult(
      { type: 'relay.credential.receipt.read.request', input: { nonce } },
      'relay.credential.receipt.read.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected credential response.',
    )
  }
  answerRelayDecision(input: RelayDecisionAnswer): Promise<RpcResult<RelayDecisionReceipt>> {
    return this.transport.callResult(
      { type: 'relay.decision.answer.request', input },
      'relay.decision.receipt.response',
      CONVERSATION_SEND_TIMEOUT_MS,
      'Unexpected Relay receipt response.',
    )
  }
  getRelayDecisionReceipt(
    input: RelayDecisionReceiptRead,
  ): Promise<RpcResult<RelayDecisionReceipt>> {
    return this.transport.callResult(
      { type: 'relay.decision.receipt.request', input },
      'relay.decision.receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Relay receipt response.',
    )
  }

  // ── Projects, Archive & Project Files ───────────────────────────────────
  prepareWorkspaceArchive(
    input: WorkspaceArchivePrepareInput,
  ): Promise<RpcResult<WorkspaceArchivePreview>> {
    return this.transport.callResult(
      { type: 'workspace-archive.prepare.request', input },
      'workspace-archive.prepare.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Invalid archive preview response.',
    )
  }
  readWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>> {
    return this.transport.callResult(
      { type: 'workspace-archive.read.request', input },
      'workspace-archive.receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Invalid archive receipt.',
    )
  }
  cancelWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>> {
    return this.transport.callResult(
      { type: 'workspace-archive.cancel.request', input },
      'workspace-archive.receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Invalid archive cancellation receipt.',
    )
  }
  getProjectCatalog(): Promise<RpcResult<ProjectCatalogState>> {
    return this.transport.callResult(
      { type: 'project-catalog.get.request' },
      'project-catalog.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected project response.',
    )
  }
  readProjectContext(input: ProjectContextInput): Promise<RpcResult<ProjectContext>> {
    return this.transport.callResult(
      { type: 'project-context.read.request', input },
      'project-context.read.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Invalid project context response.',
    )
  }
  addProjectDirectory(input: ProjectDirectoryAddInput): Promise<RpcResult<ProjectCatalogState>> {
    return this.transport.callResult(
      { type: 'project-catalog.add.request', input },
      'project-catalog.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected project response.',
    )
  }
  archiveProject(input: ProjectArchiveInput): Promise<RpcResult<ProjectCatalogState>> {
    return this.transport.callUncertain(
      { type: 'project-catalog.archive.request', input },
      'project-catalog.response',
      20_000,
      'Unexpected project response.',
      'The archive result is unconfirmed. Check this operation before trying again.',
    )
  }
  restoreProject(input: ProjectArchiveInput): Promise<RpcResult<ProjectCatalogState>> {
    return this.transport.callResult(
      { type: 'project-catalog.restore.request', input },
      'project-catalog.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected project response.',
    )
  }
  renameProject(input: ProjectNameChange): Promise<RpcResult<ProjectNameChange>> {
    return this.transport.callUncertain(
      { type: 'project-catalog.rename.request', input },
      'project-catalog.rename.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Project rename response.',
      'Reload Projects to check whether the name was saved.',
    )
  }
  readProjectFile(input: ProjectFileReadInput): Promise<RpcResult<ProjectFile>> {
    return this.transport.callResult(
      { type: 'project-file.read.request', input },
      'project-file.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Project file response.',
    )
  }

  // ── Session Catalog, Organization Recovery & Settings ───────────────────
  async getSessionCatalog(input: SessionCatalogPageInput): Promise<RpcResult<SessionCatalogPage>> {
    return ElectronUtilityProcessClient.toSessionCatalogPageResult(
      await this.transport.request(
        { type: 'session-catalog.get.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }
  getSessionPage(input: SessionPageInput): Promise<RpcResult<SessionPage>> {
    return this.transport.callResult(
      { type: 'session-page.get.request', input },
      'session-page.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Session page.',
    )
  }
  getSessionGroups(input: SessionGroupPageInput): Promise<RpcResult<SessionGroupPage>> {
    return this.transport.callResult(
      { type: 'session-groups.get.request', input },
      'session-groups.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Session group page.',
    )
  }
  async getSessionGroup(input: SessionGroupDetailInput): Promise<RpcResult<SessionGroupDetail>> {
    const result = await this.transport.request(
      { type: 'session-group.get.request', input },
      'session-group.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return this.organizationRecovery.verifySessionGroupDetail(input, result)
  }
  async getSessionMembership(input: SessionMembershipInput): Promise<RpcResult<SessionMembership>> {
    const result = await this.transport.request(
      { type: 'session-membership.get.request', input },
      'session-membership.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return this.organizationRecovery.verifySessionMembership(input, result)
  }
  locateSessionNavigation(
    input: LocateSessionNavigationInput,
  ): Promise<RpcResult<LocatedSessionNavigation>> {
    return this.transport.callResult(
      { type: 'session-navigation.locate.request', input },
      'session-navigation.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Session location.',
    )
  }
  async recoverSessionOrganization(): Promise<RpcResult<{ ready: true }>> {
    if (this.transport.isRunning()) return this.transport.waitUntilReady()
    if (
      !this.organizationRecovery.hasPendingRecovery() ||
      this.transport.hasShutdownTask() ||
      !this.transport.hasRestartOptions()
    ) {
      return {
        ok: false,
        error: UtilityTransportCore.unavailable('Restart Pact to recover the local runtime.'),
      }
    }
    // The exit handler alone clears the child. Consume pending recovery only after a new
    // Utility child is actually started so transient teardown/fork failures stay retryable.
    try {
      if (!this.transport.restartWithSavedOptions()) {
        return {
          ok: false,
          error: UtilityTransportCore.unavailable('Pact could not recover the local runtime.'),
        }
      }
    } catch {
      return {
        ok: false,
        error: UtilityTransportCore.unavailable('Pact could not recover the local runtime.'),
      }
    }
    this.organizationRecovery.consumePendingRecovery()
    return this.transport.waitUntilReady()
  }
  async getSessionCreationState(
    input: SessionCreationStateInput,
  ): Promise<RpcResult<SessionCreationState>> {
    const result = await this.transport.request(
      { type: 'session-creation.state.request', input },
      'session-creation-state.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return this.organizationRecovery.verifySessionCreationState(input, result)
  }
  createSessionGroup(input: CreateSessionGroupInput): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.create.request', input })
  }
  updateSessionGroup(input: UpdateSessionGroupInput): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.update.request', input })
  }
  moveSessionGroup(input: MoveSessionGroupInput): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.move.request', input })
  }
  dissolveSessionGroup(input: DissolveSessionGroupInput): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.dissolve.request', input })
  }
  setSessionGroup(input: SetSessionGroupInput): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.set.request', input })
  }
  prepareSessionCreation(
    input: SessionCreationPrepareInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return this.transport.callResult(
      { type: 'session-creation.prepare.request', input },
      'session-creation.prepare.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      'Unexpected Session response.',
    )
  }
  async createSession(input: SessionCreateInput): Promise<RpcResult<SessionCatalogChange>> {
    const result = await this.transport.request(
      { type: 'session.create.request', input },
      'session-catalog.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
    )
    return this.organizationRecovery.verifyCreateSession(input, result)
  }
  async renameSession(input: SessionRenameInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.transport.request(
        { type: 'session.rename.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }
  async markSessionRead(input: SessionMarkReadInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.transport.request(
        { type: 'session.mark-read.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }
  async archiveSession(input: SessionArchiveInput): Promise<RpcResult<SessionCatalogChange>> {
    const result = await this.transport.request(
      { type: 'session.archive.request', input },
      'session-catalog.response',
      input.worktreeDisposition === 'remove' ? 45_000 : 20_000,
    )
    if (result.kind === 'unknown-delivery') {
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message: 'The archive result is unconfirmed. Check this operation before trying again.',
        },
      }
    }
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(result)
  }
  async restoreSession(input: SessionArchiveInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.transport.request(
        { type: 'session.restore.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }
  async setSessionSidebarHidden(
    input: SessionSidebarHiddenInput,
  ): Promise<RpcResult<SessionCatalogChange>> {
    const result = await this.transport.request(
      { type: 'session-sidebar-hidden.set.request', input },
      'session-catalog.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind === 'unknown-delivery') {
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    }
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(result)
  }
  getSessionSettings(input: SessionSettingsInput): Promise<RpcResult<SessionSettingsEditorState>> {
    return this.transport.callResult(
      { type: 'session-settings.get.request', input },
      'session-settings.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      'Unexpected Session response.',
    )
  }
  saveSessionSettings(
    input: SessionSettingsSaveInput,
  ): Promise<RpcResult<SessionSettingsSaveResult>> {
    return this.transport.callResult(
      { type: 'session-settings.save.request', input },
      'session-settings.save.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      'Unexpected Session response.',
    )
  }
  async saveSessionPermission(
    input: SessionPermissionSaveInput,
  ): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.transport.request(
        { type: 'session-permission.save.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }
  async saveSessionSpeed(input: SessionSpeedSaveInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.transport.request(
        { type: 'session-speed.save.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }
  forkSession(input: SessionForkInput): Promise<RpcResult<SessionForkResult>> {
    return this.transport.callUncertain(
      { type: 'session.fork.request', input },
      'session.fork.response',
      input.action === 'prepare' ? 45_000 : 15_000,
      'Unexpected fork response.',
    )
  }

  // ── Conversation, Skills, Images, Inputs, Queue, Collaboration & Comments ─
  cancelSkillCatalog(sessionId: string): Promise<RpcResult<{ ready: true }>> {
    return this.transport.callResult(
      { type: 'skills.cancel.request', input: { sessionId } },
      'conversation.interests.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Skill cancellation receipt.',
    )
  }
  readSkillCatalog(input: SkillCatalogRead): Promise<RpcResult<SkillCatalogPage>> {
    return this.transport.callResult(
      { type: 'skills.read.request', input },
      'skills.page.response',
      SKILL_OPERATION_TIMEOUT_MS,
      'Unexpected Skill catalog reply.',
    )
  }
  readSkillDocument(input: SkillDocumentRead): Promise<RpcResult<SkillDocument>> {
    return this.transport.callResult(
      { type: 'skill-document.read.request', input },
      'skill-document.read.response',
      SKILL_OPERATION_TIMEOUT_MS,
      'Unexpected Skill document reply.',
    )
  }
  cancelSkillDocument(requestId: string): Promise<RpcResult<{ ready: true }>> {
    return this.transport.callResult(
      { type: 'skill-document.cancel.request', input: { requestId } },
      'skill-document.cancel.response',
      12_000,
      'Unexpected Skill document cancellation.',
    )
  }
  continuePreparedConversationInput(
    input: PreparedInputContinue,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callResult(
      { type: 'conversation.prepared-input.continue.request', input },
      'conversation.prepared-input.continue.response',
      CONVERSATION_SEND_TIMEOUT_MS,
      'Unexpected saved input response.',
    )
  }
  actOnCollaboration(input: CollaborationActionInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'collaboration.action.request', input },
      COLLABORATION_ACTION_TIMEOUT_MS[input.action],
    )
  }
  getConversation(input: ConversationGetInput): Promise<RpcResult<ConversationPage>> {
    return this.transport.callResult(
      { type: 'conversation.get.request', input },
      'conversation.page.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Conversation page response.',
    )
  }
  writeConversationImage(
    input: ImageWriteInput,
    ownerKey: string,
  ): Promise<RpcResult<ImageWriteState>> {
    return this.transport.callResult(
      { type: 'conversation.image.write.request', input, ownerKey },
      'conversation.image.write.response',
      12_000,
      'Unexpected image upload reply.',
    )
  }
  chooseConversationImages(
    sessionId: string,
    paths: string[],
    ownerKey: string,
  ): Promise<RpcResult<ConversationImage[]>> {
    return this.transport.callResult(
      { type: 'conversation.image.choose.request', sessionId, paths, ownerKey },
      'conversation.image.choose.response',
      30_000,
      'Unexpected image selection reply.',
    )
  }
  readConversationImage(
    input: ImageReadInput,
    ownerKey: string,
  ): Promise<RpcResult<ImageReadPart>> {
    return this.transport.callResult(
      { type: 'conversation.image.read.request', input, ownerKey },
      'conversation.image.read.response',
      12_000,
      'Unexpected image read reply.',
    )
  }
  writeConversationInput(
    input: ConversationInputWrite,
    ownerKey: string,
  ): Promise<RpcResult<ConversationInputState>> {
    return this.transport.callResult(
      { type: 'conversation.input.request', input, ownerKey },
      'conversation.input.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected input write response.',
    )
  }
  releaseConversationInputs(ownerKey: string): Promise<RpcResult<{ ready: true }>> {
    return this.transport.callResult(
      { type: 'conversation.input.release-owner.request', ownerKey },
      'conversation.input.release-owner.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected input release response.',
    )
  }
  sendConversationMessage(
    input: ConversationSendInput,
    ownerKey?: string,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.send.request', input, ...(ownerKey ? { ownerKey } : {}) },
      CONVERSATION_SEND_TIMEOUT_MS + (input.inputId ? CONVERSATION_SEND_BODY_READ_MS : 0),
    )
  }
  steerQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.queue.steer.request', input },
      CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
    )
  }
  returnQueuedConversationMessage(
    input: ConversationQueueReturnInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.queue.return.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  removeQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.queue.remove.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  resumeConversationQueue(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.queue.resume.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  setConversationQueueEnabled(
    input: ConversationQueueEnabledInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.queue.enabled.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  stopConversation(input: ConversationStopInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.stop.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  acceptPeerProposal(input: PeerProposalAcceptInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'peer-proposal.accept.request', input },
      CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
    )
  }
  dismissPeerProposal(input: PeerProposalDismissInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'peer-proposal.dismiss.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  respondNativePermission(
    input: NativePermissionRespondInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'native-permission.respond.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  readNativeInput(input: NativeInputRead): Promise<RpcResult<NativeInteractionDetails>> {
    return this.transport.callResult(
      { type: 'native-input.read.request', input },
      'native-input.read.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'The native input response was invalid.',
    )
  }
  respondNativeInput(input: NativeInputRespond): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'native-input.respond.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  confirmNativeInputURL(input: NativeInputRead): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'native-input.opened.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  retryConversationRun(input: ConversationRetryInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.retry.request', input },
      CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
    )
  }
  rebuildNativeContext(input: NativeContextRebuildInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'native-context.rebuild.request', input },
      CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
    )
  }
  saveCommentDraft(input: CommentDraftSaveInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'comment-draft.save.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  removeCommentDraft(input: CommentDraftRemoveInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'comment-draft.remove.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  resolveCommentSource(
    sessionId: string,
    commentId: string,
  ): Promise<RpcResult<CommentSourceResolution>> {
    return this.transport.callResult(
      { type: 'comment-source.resolve.request', sessionId, commentId },
      'comment-source.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Comment response.',
    )
  }
  setConversationInterests(
    sessionIds: string[],
    timeoutMs = WORKSPACE_OPERATION_TIMEOUT_MS,
  ): Promise<RpcResult<{ ready: true }>> {
    return this.transport.callResult(
      { type: 'conversation.interests.request', input: { sessionIds } },
      'conversation.interests.response',
      Math.min(timeoutMs, WORKSPACE_OPERATION_TIMEOUT_MS),
      'Unexpected interest acknowledgement.',
    )
  }

  // ── Side Chats ──────────────────────────────────────────────────────────
  createSideChat(input: CreateSideChatInput): Promise<RpcResult<CreateSideChatReceipt>> {
    return this.transport.callUncertain(
      { type: 'side-chat.create.request', input },
      'side-chat.create.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected side chat response.',
    )
  }
  readCreateSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<CreateSideChatReceipt | null>> {
    return this.transport.callResult(
      { type: 'side-chat.create-receipt.request', input },
      'side-chat.create-receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected side chat receipt response.',
    )
  }
  listSideChats(input: ListSideChatsInput): Promise<RpcResult<ListSideChatsPage>> {
    return this.transport.callResult(
      { type: 'side-chat.list.request', input },
      'side-chat.list.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected side chat list response.',
    )
  }
  discardEmptySideChat(
    input: DiscardEmptySideChatInput,
  ): Promise<RpcResult<DiscardEmptySideChatResult>> {
    return this.transport.callResult(
      { type: 'side-chat.discard-empty.request', input },
      'side-chat.discard-empty.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected side chat discard response.',
    )
  }
  syncSideChatToMain(
    input: SideChatSyncMainInput,
    ownerKey?: string,
  ): Promise<RpcResult<SideChatSyncMainReceipt>> {
    return this.transport.callUncertain(
      { type: 'side-chat.sync-main.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'side-chat.sync-main.response',
      CONVERSATION_SEND_TIMEOUT_MS,
      'Unexpected side chat sync response.',
    )
  }
  readSyncSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<SideChatSyncMainReceipt | null>> {
    return this.transport.callResult(
      { type: 'side-chat.sync-main-receipt.request', input },
      'side-chat.sync-main-receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected side chat sync receipt response.',
    )
  }

  // ── Workspace Changes, Checkpoints, Diffs & Worktree Delivery ───────────
  readWorkspaceChanges(input: WorkspaceChangesReadInput): Promise<RpcResult<WorkspaceChangesPage>> {
    return this.transport.callResult(
      { type: 'workspace-changes.read.request', input },
      'workspace-changes.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected workspace changes response.',
    )
  }
  readWorkspaceChangeFile(
    input: WorkspaceChangeFileReadInput,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.transport.callResult(
      { type: 'workspace-changes.file-read.request', input },
      'workspace-changes.file-response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected saved preview response.',
    )
  }
  undoWorkspaceChanges(input: WorkspaceChangesUndoInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'workspace-changes.undo.request', input },
      WORKSPACE_UNDO_TIMEOUT_MS,
    )
  }
  listSessionCheckpoints(
    input: SessionCheckpointsListInput,
  ): Promise<RpcResult<SessionCheckpointsList>> {
    return this.transport.callResult(
      { type: 'session-checkpoints.list.request', input },
      'session-checkpoints.list.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected checkpoints list response.',
    )
  }
  previewSessionCheckpointRestore(
    input: SessionCheckpointRestorePreviewInput,
  ): Promise<RpcResult<SessionCheckpointRestorePreview>> {
    return this.transport.callResult(
      { type: 'session-checkpoints.preview-restore.request', input },
      'session-checkpoints.preview-restore.response',
      WORKSPACE_IPC_RESTORE_TIMEOUT_MS,
      'Unexpected restore preview response.',
    )
  }
  restoreSessionCheckpoint(
    input: SessionCheckpointRestoreInput,
  ): Promise<RpcResult<SessionCheckpointRestoreResult>> {
    return this.transport.callUncertain(
      { type: 'session-checkpoints.restore.request', input },
      'session-checkpoints.restore.response',
      WORKSPACE_IPC_RESTORE_TIMEOUT_MS,
      'Unexpected checkpoint restore response.',
      'Checkpoint restore timed out or disconnected before confirmation. Inspect your workspace files before retrying.',
    )
  }
  restoreAndForkSessionCheckpoint(
    input: SessionCheckpointRestoreAndForkInput,
  ): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>> {
    return this.transport.callUncertain(
      { type: 'session-checkpoints.restore-and-fork.request', input },
      'session-checkpoints.restore-and-fork.response',
      WORKSPACE_IPC_RESTORE_AND_FORK_TIMEOUT_MS,
      'Unexpected restore-and-fork response.',
      'Restore and fork timed out or disconnected before confirmation. Inspect your workspace files and sidebar before retrying.',
    )
  }
  readSessionDiff(input: SessionDiffReadInput): Promise<RpcResult<SessionDiffPage>> {
    return this.transport.callResult(
      { type: 'session-diff.read.request', input },
      'session-diff.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected session diff response.',
    )
  }
  readSessionDiffFile(
    input: SessionDiffFileReadInput,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.transport.callResult(
      { type: 'session-diff.file-read.request', input },
      'workspace-changes.file-response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected session diff file response.',
    )
  }
  listProjectWorktrees(
    input: ProjectWorktreeListInput,
  ): Promise<RpcResult<ProjectWorktreeOverview>> {
    return this.transport.callResult(
      { type: 'project-worktrees.list.request', input },
      'project-worktrees.list.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected project worktrees response.',
    )
  }
  bindSessionWorktree(
    input: SessionWorktreeBindInput,
  ): Promise<RpcResult<SessionWorktreeMutationResult>> {
    return this.transport.callUncertain(
      { type: 'session-worktree.bind.request', input },
      'session-worktree.bind.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected session worktree response.',
      'Worktree switch timed out before confirmation. Refresh the Session before retrying.',
    )
  }
  recreateSessionWorktree(
    input: SessionWorktreeRecreateInput,
  ): Promise<RpcResult<SessionWorktreeMutationResult>> {
    return this.transport.callUncertain(
      { type: 'session-worktree.recreate.request', input },
      'session-worktree.recreate.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected worktree recreate response.',
      'Worktree recreation timed out before confirmation. Refresh the Session before retrying.',
    )
  }
  inspectWorktreeDelivery(
    input: WorktreeDeliveryInspectInput,
  ): Promise<RpcResult<WorktreeDeliveryStatus>> {
    return this.transport.callResult(
      { type: 'worktree-delivery.inspect.request', input },
      'worktree-delivery.inspect.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected worktree delivery response.',
    )
  }
  commitWorktree(input: WorktreeCommitInput): Promise<RpcResult<WorktreeCommitResult>> {
    return this.transport.callUncertain(
      { type: 'worktree-delivery.commit.request', input },
      'worktree-delivery.commit.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected worktree commit response.',
      'Commit timed out before confirmation. Recheck status before retrying.',
    )
  }
  squashMergeWorktree(
    input: WorktreeSquashMergeInput,
  ): Promise<RpcResult<WorktreeSquashMergeResult>> {
    return this.transport.callUncertain(
      { type: 'worktree-delivery.squash-merge.request', input },
      'worktree-delivery.squash-merge.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected squash merge response.',
      'Squash merge timed out before confirmation. Recheck status before retrying.',
    )
  }
  undoWorktreeMerge(input: WorktreeUndoMergeInput): Promise<RpcResult<WorktreeUndoMergeResult>> {
    return this.transport.callUncertain(
      { type: 'worktree-delivery.undo-merge.request', input },
      'worktree-delivery.undo-merge.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected undo merge response.',
      'Undo merge timed out before confirmation. Recheck status before retrying.',
    )
  }

  // ── Terminals & Tracked Mirror ──────────────────────────────────────────
  async listTerminals(input: TerminalListInput): Promise<RpcResult<TerminalListResult>> {
    const result = await this.transport.callResult(
      { type: 'terminal.list.request', input },
      'terminal.list.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal list response.',
    )
    if (result.ok) {
      this.terminalMirror.syncProjectList(input.projectId, result.value.terminals)
    }
    return result
  }
  createTerminal(input: TerminalCreateInput): Promise<RpcResult<TerminalSummary>> {
    return this.transport.callResult(
      { type: 'terminal.create.request', input },
      'terminal.create.response',
      6_000,
      'Unexpected terminal create response.',
    )
  }
  setTerminalVisibility(
    input: TerminalVisibilityInput,
  ): Promise<RpcResult<TerminalVisibilityResult>> {
    return this.transport.callResult(
      { type: 'terminal.visibility.request', input },
      'terminal.visibility.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal visibility response.',
    )
  }
  releaseProjectTerminalViews(projectId: string): Promise<RpcResult<{ released: true }>> {
    return this.terminalMirror.releaseProjectViews(projectId, (input) =>
      this.setTerminalVisibility(input),
    )
  }
  writeTerminal(input: TerminalWriteInput): Promise<RpcResult<TerminalWriteResult>> {
    return this.transport.callResult(
      { type: 'terminal.write.request', input },
      'terminal.write.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal write response.',
    )
  }
  resizeTerminal(input: TerminalResizeInput): Promise<RpcResult<TerminalResizeResult>> {
    return this.transport.callResult(
      { type: 'terminal.resize.request', input },
      'terminal.resize.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal resize response.',
    )
  }
  async closeTerminal(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>> {
    const result = await this.transport.callResult(
      { type: 'terminal.close.request', input },
      'terminal.close.response',
      6_000,
      'Unexpected terminal close response.',
    )
    if (result.ok && result.value.closed) {
      this.terminalMirror.recordClosed(input.terminalId)
    }
    return result
  }
  readTerminalSnapshot(input: TerminalSnapshotInput): Promise<RpcResult<TerminalSnapshotResult>> {
    return this.transport.callResult(
      { type: 'terminal.snapshot.request', input },
      'terminal.snapshot.response',
      15_000,
      'Unexpected terminal snapshot response.',
    )
  }
  getTrackedTerminal(terminalId: string): TerminalSummary | undefined {
    return this.terminalMirror.get(terminalId)
  }
  trackedOpenTerminalCount(): number {
    return this.terminalMirror.trackedOpenTerminalCount()
  }
  searchWorkspace(input: WorkspaceSearchInput): Promise<RpcResult<WorkspaceSearchResult>> {
    return this.transport.callResult(
      { type: 'workspace-search.query.request', input },
      'workspace-search.query.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected workspace search response.',
    )
  }

  // ── Private Helpers ─────────────────────────────────────────────────────
  private async sessionGroupMutation(
    request: SessionGroupMutationRequest,
  ): Promise<RpcResult<SessionGroupMutation>> {
    const result = await this.transport.request(
      request,
      'session-group-change.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return this.organizationRecovery.verifySessionGroupMutation(request, result)
  }

  private async readRelayCredential(
    input: RelayCredentialReveal,
  ): Promise<RpcResult<RelayCredentialStored>> {
    const deadlineAt = Math.min(input.deadlineAt, Date.now() + RELAY_CREDENTIAL_TIMEOUT_MS)
    if (deadlineAt <= Date.now()) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      }
    }
    return this.transport.callResult(
      {
        type: 'relay.credential.read.request',
        input: { expectedRevision: input.expectedRevision, deadlineAt },
      },
      'relay.credential.read.response',
      Math.min(RELAY_CREDENTIAL_TIMEOUT_MS, deadlineAt - Date.now()),
      'Unexpected credential response.',
    )
  }

  private async writeRelayCredential(
    input: RelayCredentialWrite,
  ): Promise<RpcResult<RelayCredentialReceipt>> {
    if (input.deadlineAt <= Date.now()) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      }
    }
    return this.transport.callUncertain(
      { type: 'relay.credential.write.request', input },
      'relay.credential.write.response',
      Math.min(RELAY_CREDENTIAL_TIMEOUT_MS, input.deadlineAt - Date.now()),
      'Unexpected credential response.',
      'Couldn’t confirm the API key change. Check its current status.',
    )
  }

  private static toRuntimePreparationResult(
    result: UtilityTransportResult,
  ): RpcResult<RuntimePreparation> {
    if (result.kind !== 'response') {
      return {
        ok: false,
        error:
          result.error.code === 'RUNTIME_UNAVAILABLE'
            ? {
                ...result.error,
                message: 'Pact couldn’t reach its background service. Restart Pact and try again.',
              }
            : result.error,
      }
    }
    if (result.response.type !== 'runtime-preparation.response') {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Pact background service returned an unexpected response.',
        },
      }
    }
    return result.response.result
  }

  private static toSessionCatalogPageResult(
    result: UtilityTransportResult,
  ): RpcResult<SessionCatalogPage> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-catalog.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (reply.value.kind === 'page') return { ok: true, value: reply.value }
    }
    return { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session page.' } }
  }

  private static toSessionCatalogChangeResult(
    result: UtilityTransportResult,
  ): RpcResult<SessionCatalogChange> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-catalog.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (reply.value.kind === 'change') return { ok: true, value: reply.value }
    }
    return { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session change.' } }
  }
}

export function createUtilityProcessClient(): UtilityProcessClient {
  return new ElectronUtilityProcessClient()
}
