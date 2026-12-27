import { app, type MessagePortMain } from 'electron'
import { join } from 'node:path'

import {
  LOCAL_TELEMETRY_SESSION_STATE_TIMEOUT_MS,
  nativeAttentionPageSchema,
  nativeJumpListSuppressionResultSchema,
  NATIVE_METADATA_TIMEOUT_MS,
  nativePresenceSnapshotSchema,
  nativeQuitCancelledResultSchema,
  nativeQuitPreparationSchema,
  nativeSessionOpenedResultSchema,
  sessionCatalogChangeSchema,
  SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  WORKSPACE_OPERATION_TIMEOUT_MS as WORKSPACE_UNDO_TIMEOUT_MS,
  type RequestedAgentsInput,
  type SessionDeleteConfirmInput,
  type SessionDeletePrepareInput,
  type SessionDeletePreview,
  type SessionDeleteReceipt,
  type CollaborationAction,
  type CollaborationActionInput,
  type RevokeDelegationPolicyInput,
  type RoleDelegationRespondInput,
  type CommentDraftRemoveInput,
  type CommentDraftSaveInput,
  type CommentSourceResolution,
  type ConversationGetInput,
  type ConversationImage,
  type ConversationInputState,
  type ConversationInputWrite,
  type ConversationMentionPreviewInput,
  type ConversationMentionPreviewResult,
  type ConversationMentionSearchInput,
  type ConversationMentionSearchResult,
  type ConversationPage,
  type ConversationPatch,
  type ConversationQueueActionInput,
  type ConversationQueueEnabledInput,
  type ConversationQueueReturnInput,
  type ConversationReturnedInputActionInput,
  type ConversationSendInput,
  type ConversationStopInput,
  type RecoverOccupiedContextInput,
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
  type LocalTelemetrySessionState,
  type LocalTelemetrySessionStateInput,
  type LoopBreakerActionInput,
  type LoopBreakerActionResult,
  type LocatedSessionNavigation,
  type LocateSessionNavigationInput,
  type MoveSessionGroupInput,
  type NativeAttentionPage,
  type NativeAttentionReadInput,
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
  type ExternalEditorTargetRootInput,
  type ExternalEditorTargetRootResult,
  type PersistableExternalEditorId,
  type PreferredEditorUpdateInput,
  type ProjectArchiveInput,
  type ProjectCatalogState,
  type ProjectContext,
  type ProjectContextInput,
  type ProjectDirectoryAddInput,
  type ProjectFile,
  type ProjectFileReadInput,
  type ProjectImageReadInput,
  type UtilityProjectImage,
  type ProjectNameChange,
  type ProjectScript,
  type ProjectScriptDeleteInput,
  type ProjectScriptDeleteResult,
  type ProjectScriptPackageJsonPreviewInput,
  type ProjectScriptPackageJsonPreviewResult,
  type ProjectScriptReorderInput,
  type ProjectScriptRunInput,
  type ProjectScriptRunResult,
  type ProjectScriptSaveInput,
  type ProjectScriptsListInput,
  type ProjectScriptsListResult,
  type ProjectSessionDefaultsEditorState,
  type ProjectSessionDefaultsGetInput,
  type ProjectSessionDefaultsResetInput,
  type ProjectSessionDefaultsSaveInput,
  type ProjectSessionDefaultsState,
  type ProjectWorktreeListInput,
  type ProjectWorktreeOverview,
  type ProviderUsageCancelResult,
  type ProviderUsageReadInput,
  type ProviderUsageSnapshot,
  type ProviderUsageUtilityCancelInput,
  type ProviderUsageUtilityRefreshInput,
  type ReadSideChatReceiptInput,
  type ResolveLeadHandoffProposalInput,
  type RpcResult,
  type RuntimeAgentEnabledUpdate,
  type RuntimeExecutablePathReset,
  type RuntimeExecutablePathUpdate,
  type RuntimeHealth,
  type RuntimePreparation,
  type RuntimePreparationGetInput,
  type SessionRestoreInput,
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
  type RuntimePreparationInvalidatedEvent,
  type SessionCatalogPushEvent,
  type SessionNotificationEvent,
  type SessionUsageGetInput,
  type SessionUsageSnapshot,
  type SessionPage,
  type SessionPageInput,
  type SessionPermissionSaveInput,
  type SessionPinInput,
  type SessionRenameInput,
  type SessionSettingsEditorState,
  type SessionSettingsInput,
  type SessionSettingsSaveInput,
  type SessionSettingsSaveResult,
  type SessionSidebarHiddenInput,
  type SessionSpeedSaveInput,
  type SessionLeadModelSaveInput,
  type SessionWorktreeInspectMainInput,
  type SessionWorktreeInspectExitInput,
  type SessionWorktreeMainInspection,
  type SessionWorktreeExitInspection,
  type SessionWorktreeBindInput,
  type SessionWorktreeMutationResult,
  type SessionWorktreeRecreateInput,
  type SetSessionGroupInput,
  type SideChatSyncMainInput,
  type SideChatSyncMainReceipt,
  type ApproveUniversalSkillInput,
  type CreateBlankUniversalSkillInput,
  type ReadSkillChangeProposalInput,
  type SkillChangeProposalDetail,
  type ResolveSkillChangeProposalInput,
  type ResolveSkillChangeProposalResult,
  type DeleteUniversalSkillInput,
  type DeleteUniversalSkillResult,
  type DiscardSkillImportReviewInput,
  type DiscardSkillImportReviewResult,
  type InspectRemoteSkillUrlInput,
  type InspectLocalSkillDirectoryInput,
  type InstallReviewedSkillInput,
  type ListUniversalSkillsInput,
  type ListUniversalSkillsResult,
  type ReadSkillImportReviewFileInput,
  type ReadSkillImportReviewFileResult,
  type ReadUniversalSkillPreviewInput,
  type SetUniversalSkillEnabledInput,
  type UniversalSkill,
  type UniversalSkillDocument,
  type UniversalSkillImportReview,
  type SkillCatalogPage,
  type SkillCatalogRead,
  type SkillDocument,
  type SkillDocumentRead,
  type TerminalClaimControlInput,
  type TerminalClaimControlResult,
  type TerminalCloseInput,
  type TerminalCloseResult,
  type TerminalCreateInput,
  type TerminalListInput,
  type TerminalListResult,
  type TerminalOutputEvent,
  type TerminalPortRevokedEvent,
  type TerminalReleaseRemoteControlInput,
  type TerminalReleaseRemoteControlResult,
  type TerminalResizeInput,
  type TerminalResizeResult,
  type TerminalRemoteViewInput,
  type TerminalRemoteViewResult,
  type TerminalSnapshotInput,
  type TerminalSnapshotResult,
  type TerminalStateEvent,
  type TerminalSummary,
  type TerminalTailReadInput,
  type TerminalTailReadResult,
  type TerminalVisibilityInput,
  type TerminalVisibilityResult,
  type TerminalWriteInput,
  type TerminalWriteResult,
  type UpdateSessionGroupInput,
  type UtilityResponse,
  type WorkingTreeDiffFileReadInput,
  type WorkingTreeDiffPage,
  type WorkingTreeDiffReadInput,
  type WorkspaceArchiveOperationInput,
  type WorkspaceArchivePrepareInput,
  type WorkspaceArchivePreview,
  type WorkspaceArchiveReceipt,
  type WorkspaceChangeFilePreview,
  type WorkspaceChangeFileReadInput,
  type WorkspaceChangesPage,
  type WorkspaceChangesReadInput,
  type WorkspaceChangesUndoInput,
  type WorkspaceFileSearchInput,
  type WorkspaceFileSearchResult,
  type WorkspaceSearchResolveInput,
  type WorkspaceSearchResolution,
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

export type { UtilityProcessStartOptions, UtilityRequestPayload, UtilityTransportResult }

const RUNTIME_PREPARATION_TIMEOUT_MS = 30_000
const CONVERSATION_PREPARATION_IPC_TIMEOUT_MS = 40_000
// Send composes optional 15s advice with preparation (up to 38s for Antigravity) and transport margin.
const CONVERSATION_SEND_TIMEOUT_MS = 15_000 + CONVERSATION_PREPARATION_IPC_TIMEOUT_MS
// A sealed input may first use the existing bounded 10s complete body read.
const CONVERSATION_SEND_BODY_READ_MS = 10_000
const DEFAULT_SESSION_SETTINGS_TIMEOUT_MS = 45_000
const PROVIDER_USAGE_REFRESH_TIMEOUT_MS = 40_000
const SKILL_OPERATION_TIMEOUT_MS = 40_000
const SKILL_REPLY = [SKILL_OPERATION_TIMEOUT_MS, 'Unexpected Skill reply.'] as const
const WORKSPACE_OPERATION_TIMEOUT_MS = 5_000
// Strict inner < middle < outer read timeout hierarchy (12s Utility IPC < 18s Remote Relay < 20s Renderer initial sync).
const CONVERSATION_READ_IPC_TIMEOUT_MS = 12_000
const WORKSPACE_IPC_READ_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 5_000
const WORKSPACE_IPC_RESTORE_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 10_000
const WORKSPACE_IPC_RESTORE_AND_FORK_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 45_000
const WORKTREE_IPC_TIMEOUT_MS = SESSION_WORKTREE_OPERATION_TIMEOUT_MS + 10_000

const COLLABORATION_ACTION_TIMEOUT_MS: Record<CollaborationAction, number> = {
  execute: CONVERSATION_SEND_TIMEOUT_MS,
  review_plan: CONVERSATION_SEND_TIMEOUT_MS,
  continue_plan_review: CONVERSATION_SEND_TIMEOUT_MS,
  rebind_plan_reviewer: CONVERSATION_SEND_TIMEOUT_MS,
  review_code: CONVERSATION_SEND_TIMEOUT_MS,
  fix: CONVERSATION_SEND_TIMEOUT_MS,
  resume: CONVERSATION_SEND_TIMEOUT_MS,
  retry: CONVERSATION_SEND_TIMEOUT_MS,
  recover_plan: CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
}

type SendArgs<T> = [input: T, ownerKey?: string, remoteRestricted?: boolean]

type SkillRpc<I, O> = (
  input: I,
  remoteRestricted?: boolean,
  callerKey?: string,
) => Promise<RpcResult<O>>
export interface UtilityProcessClient {
  readWorkspaceChanges(input: WorkspaceChangesReadInput): Promise<RpcResult<WorkspaceChangesPage>>
  readWorkspaceChangeFile(
    input: WorkspaceChangeFileReadInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  undoWorkspaceChanges(
    input: WorkspaceChangesUndoInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<ConversationPatch>>
  listSessionCheckpoints?(
    input: SessionCheckpointsListInput,
  ): Promise<RpcResult<SessionCheckpointsList>>
  previewSessionCheckpointRestore?(
    input: SessionCheckpointRestorePreviewInput,
  ): Promise<RpcResult<SessionCheckpointRestorePreview>>
  restoreSessionCheckpoint?(
    input: SessionCheckpointRestoreInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionCheckpointRestoreResult>>
  restoreAndForkSessionCheckpoint?(
    input: SessionCheckpointRestoreAndForkInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>>
  readSessionDiff?(input: SessionDiffReadInput): Promise<RpcResult<SessionDiffPage>>
  readSessionDiffFile?(
    input: SessionDiffFileReadInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  readWorkingTreeDiff?(input: WorkingTreeDiffReadInput): Promise<RpcResult<WorkingTreeDiffPage>>
  readWorkingTreeDiffFile?(
    input: WorkingTreeDiffFileReadInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  getPreferredEditor?(): Promise<RpcResult<PersistableExternalEditorId | null>>
  setPreferredEditor?(
    input: PreferredEditorUpdateInput,
  ): Promise<RpcResult<PersistableExternalEditorId | null>>
  resolveExternalEditorRoot?(
    input: ExternalEditorTargetRootInput,
  ): Promise<RpcResult<ExternalEditorTargetRootResult>>
  listProjectWorktrees?(
    input: ProjectWorktreeListInput,
  ): Promise<RpcResult<ProjectWorktreeOverview>>
  inspectMainForWorktreePromotion?(
    input: SessionWorktreeInspectMainInput,
  ): Promise<RpcResult<SessionWorktreeMainInspection>>
  inspectWorktreeForExit?(
    input: SessionWorktreeInspectExitInput,
  ): Promise<RpcResult<SessionWorktreeExitInspection>>
  bindSessionWorktree?(
    input: SessionWorktreeBindInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionWorktreeMutationResult>>
  recreateSessionWorktree?(
    input: SessionWorktreeRecreateInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionWorktreeMutationResult>>
  inspectWorktreeDelivery?(
    input: WorktreeDeliveryInspectInput,
  ): Promise<RpcResult<WorktreeDeliveryStatus>>
  commitWorktree?(
    input: WorktreeCommitInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorktreeCommitResult>>
  squashMergeWorktree?(
    input: WorktreeSquashMergeInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorktreeSquashMergeResult>>
  undoWorktreeMerge?(
    input: WorktreeUndoMergeInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorktreeUndoMergeResult>>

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
  saveSessionLeadModel(input: SessionLeadModelSaveInput): Promise<RpcResult<SessionCatalogChange>>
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
  setRuntimeAgentEnabled?(input: RuntimeAgentEnabledUpdate): Promise<RpcResult<RuntimePreparation>>
  resetRuntimeExecutablePath?(
    input: RuntimeExecutablePathReset,
  ): Promise<RpcResult<RuntimePreparation>>
  getDefaultSessionSettingsEditorState(
    requestedAgents?: RequestedAgentsInput,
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
  restoreSession(input: SessionRestoreInput): Promise<RpcResult<SessionCatalogChange>>
  prepareDeleteSession?(input: SessionDeletePrepareInput): Promise<RpcResult<SessionDeletePreview>>
  confirmDeleteSession?(input: SessionDeleteConfirmInput): Promise<RpcResult<SessionDeleteReceipt>>
  setSessionSidebarHidden(
    input: SessionSidebarHiddenInput,
  ): Promise<RpcResult<SessionCatalogChange>>
  setSessionPinned(input: SessionPinInput): Promise<RpcResult<SessionCatalogChange>>
  getProjectSessionDefaultsEditorState(
    input: ProjectSessionDefaultsGetInput,
  ): Promise<RpcResult<ProjectSessionDefaultsEditorState>>
  saveProjectSessionDefaults(
    input: ProjectSessionDefaultsSaveInput,
  ): Promise<RpcResult<ProjectSessionDefaultsState>>
  resetProjectSessionDefaults(
    input: ProjectSessionDefaultsResetInput,
  ): Promise<RpcResult<ProjectSessionDefaultsState>>
  getSessionSettings(input: SessionSettingsInput): Promise<RpcResult<SessionSettingsEditorState>>
  saveSessionSettings(
    input: SessionSettingsSaveInput,
  ): Promise<RpcResult<SessionSettingsSaveResult>>
  cancelSkillCatalog(sessionId: string): Promise<RpcResult<{ ready: true }>>
  readSkillDocument: SkillRpc<SkillDocumentRead, SkillDocument>
  cancelSkillDocument(requestId: string, callerKey?: string): Promise<RpcResult<{ ready: true }>>
  listUniversalSkills: SkillRpc<ListUniversalSkillsInput, ListUniversalSkillsResult>
  readUniversalSkillPreview: SkillRpc<ReadUniversalSkillPreviewInput, UniversalSkillDocument>
  setUniversalSkillEnabled: SkillRpc<SetUniversalSkillEnabledInput, UniversalSkill>
  approveUniversalSkill: SkillRpc<ApproveUniversalSkillInput, UniversalSkill>
  readSkillChangeProposal: SkillRpc<ReadSkillChangeProposalInput, SkillChangeProposalDetail>
  resolveSkillChangeProposal: SkillRpc<
    ResolveSkillChangeProposalInput,
    ResolveSkillChangeProposalResult
  >
  deleteUniversalSkill: SkillRpc<DeleteUniversalSkillInput, DeleteUniversalSkillResult>
  createBlankUniversalSkill: SkillRpc<CreateBlankUniversalSkillInput, UniversalSkill>
  inspectRemoteSkillUrl: SkillRpc<InspectRemoteSkillUrlInput, UniversalSkillImportReview>
  inspectLocalSkillDirectory: SkillRpc<InspectLocalSkillDirectoryInput, UniversalSkillImportReview>
  readSkillImportReviewFile: SkillRpc<
    ReadSkillImportReviewFileInput,
    ReadSkillImportReviewFileResult
  >
  installReviewedSkill: SkillRpc<InstallReviewedSkillInput, UniversalSkill>
  discardSkillImportReview: SkillRpc<DiscardSkillImportReviewInput, DiscardSkillImportReviewResult>
  readSkillCatalog: SkillRpc<SkillCatalogRead, SkillCatalogPage>
  actOnCollaboration(
    input: CollaborationActionInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<ConversationPatch>>
  respondRoleDelegation(input: RoleDelegationRespondInput): Promise<RpcResult<ConversationPatch>>
  revokeDelegationPolicy(input: RevokeDelegationPolicyInput): Promise<RpcResult<ConversationPatch>>
  resolveLeadHandoffProposal(
    input: ResolveLeadHandoffProposalInput,
  ): Promise<RpcResult<ConversationPatch>>
  getConversation(
    input: ConversationGetInput,
    remoteRestricted?: true,
  ): Promise<RpcResult<ConversationPage>>
  getSessionUsage?(input: SessionUsageGetInput): Promise<RpcResult<SessionUsageSnapshot>>
  respondLoopBreaker?(input: LoopBreakerActionInput): Promise<RpcResult<LoopBreakerActionResult>>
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
    ...args: SendArgs<ConversationSendInput>
  ): Promise<RpcResult<ConversationPatch>>
  stopConversation(input: ConversationStopInput): Promise<RpcResult<ConversationPatch>>
  recoverOccupiedNativeContext?(
    input: RecoverOccupiedContextInput,
  ): Promise<RpcResult<ConversationPatch>>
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
  saveCommentDraft(input: CommentDraftSaveInput): Promise<RpcResult<ConversationPatch>>
  removeCommentDraft(input: CommentDraftRemoveInput): Promise<RpcResult<ConversationPatch>>
  resolveCommentSource(
    sessionId: string,
    commentId: string,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<CommentSourceResolution>>
  resolveReturnedInput(
    input: ConversationReturnedInputActionInput,
  ): Promise<RpcResult<ConversationPatch>>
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
    ...args: SendArgs<SideChatSyncMainInput>
  ): Promise<RpcResult<SideChatSyncMainReceipt>>
  readSyncSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<SideChatSyncMainReceipt | null>>
  subscribeConversation(listener: (patch: ConversationPatch, progress: boolean) => void): () => void
  subscribeSessionNotifications?(listener: (event: SessionNotificationEvent) => void): () => void
  subscribeSessionCatalogPush?(listener: (event: SessionCatalogPushEvent) => void): () => void
  subscribeRuntimePreparationInvalidated?(
    listener: (event: RuntimePreparationInvalidatedEvent) => void,
  ): () => void
  readProjectFile(input: ProjectFileReadInput): Promise<RpcResult<ProjectFile>>
  readProjectImage(
    input: ProjectImageReadInput,
    remoteRestricted?: boolean,
    options?: { readonly streamGrant?: boolean | undefined },
  ): Promise<RpcResult<UtilityProjectImage>>
  cancelProjectPreviewRead?(requestId: string): Promise<RpcResult<{ ready: true }>>
  listTerminals(input: TerminalListInput, ownerKey?: string): Promise<RpcResult<TerminalListResult>>
  createTerminal(input: TerminalCreateInput, ownerKey?: string): Promise<RpcResult<TerminalSummary>>
  setTerminalVisibility(
    input: TerminalVisibilityInput,
  ): Promise<RpcResult<TerminalVisibilityResult>>
  releaseProjectTerminalViews(projectId: string): Promise<RpcResult<{ released: true }>>
  writeTerminal(
    input: TerminalWriteInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalWriteResult>>
  resizeTerminal(
    input: TerminalResizeInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalResizeResult>>
  closeTerminal(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>>
  readTerminalSnapshot(input: TerminalSnapshotInput): Promise<RpcResult<TerminalSnapshotResult>>
  readRemoteTerminalView?(
    input: TerminalRemoteViewInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalRemoteViewResult>>
  claimTerminalControl?(
    input: TerminalClaimControlInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalClaimControlResult>>
  releaseRemoteTerminalControl?(
    input: TerminalReleaseRemoteControlInput,
  ): Promise<RpcResult<TerminalReleaseRemoteControlResult>>
  readTerminalTail?(input: TerminalTailReadInput): Promise<RpcResult<TerminalTailReadResult>>
  listProjectScripts?(input: ProjectScriptsListInput): Promise<RpcResult<ProjectScriptsListResult>>
  saveProjectScript?(input: ProjectScriptSaveInput): Promise<RpcResult<ProjectScript>>
  deleteProjectScript?(
    input: ProjectScriptDeleteInput,
  ): Promise<RpcResult<ProjectScriptDeleteResult>>
  reorderProjectScripts?(
    input: ProjectScriptReorderInput,
  ): Promise<RpcResult<ProjectScriptsListResult>>
  previewPackageJsonScripts?(
    input: ProjectScriptPackageJsonPreviewInput,
  ): Promise<RpcResult<ProjectScriptPackageJsonPreviewResult>>
  runProjectScript?(
    input: ProjectScriptRunInput,
    ownerKey?: string,
  ): Promise<RpcResult<ProjectScriptRunResult>>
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
  resolveWorkspaceSearchHit?(
    input: WorkspaceSearchResolveInput,
  ): Promise<RpcResult<WorkspaceSearchResolution>>
  searchWorkspace(
    input: WorkspaceSearchInput,
    remoteRestricted?: true,
  ): Promise<RpcResult<WorkspaceSearchResult>>
  searchWorkspaceFiles?(
    input: WorkspaceFileSearchInput,
  ): Promise<RpcResult<WorkspaceFileSearchResult>>
  searchConversationMentions?(
    input: ConversationMentionSearchInput,
  ): Promise<RpcResult<ConversationMentionSearchResult>>
  readConversationMentionPreview?(
    input: ConversationMentionPreviewInput,
  ): Promise<RpcResult<ConversationMentionPreviewResult>>
  getLocalTelemetrySessionState?(
    input: LocalTelemetrySessionStateInput,
  ): Promise<RpcResult<LocalTelemetrySessionState>>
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
  subscribeConversation(
    listener: (patch: ConversationPatch, progress: boolean) => void,
  ): () => void {
    return this.transport.subscribeConversation(listener)
  }
  subscribeSessionNotifications(listener: (event: SessionNotificationEvent) => void): () => void {
    return this.transport.subscribeSessionNotifications(listener)
  }
  subscribeSessionCatalogPush(listener: (event: SessionCatalogPushEvent) => void): () => void {
    return this.transport.subscribeSessionCatalogPush(listener)
  }
  subscribeRuntimePreparationInvalidated(
    listener: (event: RuntimePreparationInvalidatedEvent) => void,
  ): () => void {
    return this.transport.subscribeRuntimePreparationInvalidated(listener)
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
  async setRuntimeAgentEnabled(
    input: RuntimeAgentEnabledUpdate,
  ): Promise<RpcResult<RuntimePreparation>> {
    return ElectronUtilityProcessClient.toRuntimePreparationResult(
      await this.transport.request(
        { type: 'runtime-preparation.enabled.set.request', input },
        'runtime-preparation.response',
        RUNTIME_PREPARATION_TIMEOUT_MS,
      ),
    )
  }
  async resetRuntimeExecutablePath(
    input: RuntimeExecutablePathReset,
  ): Promise<RpcResult<RuntimePreparation>> {
    return ElectronUtilityProcessClient.toRuntimePreparationResult(
      await this.transport.request(
        { type: 'runtime-preparation.path.reset.request', input },
        'runtime-preparation.response',
        RUNTIME_PREPARATION_TIMEOUT_MS,
      ),
    )
  }
  getDefaultSessionSettingsEditorState(
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return this.transport.callResult(
      {
        type: 'default-session-settings.get.request',
        ...(requestedAgents ? { input: { requestedAgents } } : {}),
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

  // ── Projects, Archive & Project Files ───────────────────────────────────
  prepareWorkspaceArchive(
    input: WorkspaceArchivePrepareInput,
  ): Promise<RpcResult<WorkspaceArchivePreview>> {
    return this.transport.callUncertain(
      { type: 'workspace-archive.prepare.request', input },
      'workspace-archive.prepare.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Invalid archive preview response.',
      'The archive preparation could not be confirmed. Try again.',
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
    return this.transport.callUncertain(
      { type: 'workspace-archive.cancel.request', input },
      'workspace-archive.receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Invalid archive cancellation receipt.',
      'The archive cancellation result is unconfirmed. Check this operation before trying again.',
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
    return this.transport.callUncertain(
      { type: 'project-catalog.restore.request', input },
      'project-catalog.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected project response.',
      'The restore result is unconfirmed. Check the sidebar before trying again.',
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
  readProjectImage(
    input: ProjectImageReadInput,
    remoteRestricted?: boolean,
    options?: { readonly streamGrant?: boolean | undefined },
  ): Promise<RpcResult<UtilityProjectImage>> {
    return this.transport.callResult(
      {
        type: 'project-image.read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
        ...(options?.streamGrant ? { streamGrant: true } : {}),
      },
      'project-image.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Project image response.',
    )
  }
  cancelProjectPreviewRead(requestId: string): Promise<RpcResult<{ ready: true }>> {
    return this.transport.callResult(
      { type: 'project-preview.cancel.request', input: { requestId } },
      'project-preview.cancel.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected Project preview cancel response.',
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
  async restoreSession(input: SessionRestoreInput): Promise<RpcResult<SessionCatalogChange>> {
    const result = await this.transport.request(
      { type: 'session.restore.request', input },
      'session-catalog.response',
      WORKTREE_IPC_TIMEOUT_MS,
    )
    if (result.kind === 'unknown-delivery') {
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message: 'The restore result is unconfirmed. Check its saved state before trying again.',
        },
      }
    }
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(result)
  }
  prepareDeleteSession(input: SessionDeletePrepareInput): Promise<RpcResult<SessionDeletePreview>> {
    return this.transport.callUncertain(
      { type: 'session.delete.prepare.request', input },
      'session.delete.prepare.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Invalid delete session preview response.',
      'The deletion preparation could not be confirmed. Try again.',
    )
  }
  async confirmDeleteSession(
    input: SessionDeleteConfirmInput,
  ): Promise<RpcResult<SessionDeleteReceipt>> {
    const result = await this.transport.request(
      { type: 'session.delete.confirm.request', input },
      'session.delete.confirm.response',
      input.worktreeDisposition === 'remove' ? 45_000 : 20_000,
    )
    if (result.kind === 'unknown-delivery') {
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message:
            'The deletion result could not be confirmed. Reload or check the sidebar before trying again.',
        },
      }
    }
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type !== 'session.delete.confirm.response') {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Invalid delete session receipt.' },
      }
    }
    return result.response.result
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
  async setSessionPinned(input: SessionPinInput): Promise<RpcResult<SessionCatalogChange>> {
    const result = await this.transport.request(
      { type: 'session-pin.set.request', input },
      'session-catalog.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind === 'unknown-delivery') {
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    }
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(result)
  }
  getProjectSessionDefaultsEditorState(
    input: ProjectSessionDefaultsGetInput,
  ): Promise<RpcResult<ProjectSessionDefaultsEditorState>> {
    return this.transport.callResult(
      { type: 'project-session-defaults.get.request', input },
      'project-session-defaults.get.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      'Unexpected project defaults response.',
    )
  }
  saveProjectSessionDefaults(
    input: ProjectSessionDefaultsSaveInput,
  ): Promise<RpcResult<ProjectSessionDefaultsState>> {
    return this.transport.callUncertain(
      { type: 'project-session-defaults.save.request', input },
      'project-session-defaults.state.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      'Unexpected project defaults save response.',
      'The project defaults save could not be confirmed. Check saved settings before trying again.',
    )
  }
  resetProjectSessionDefaults(
    input: ProjectSessionDefaultsResetInput,
  ): Promise<RpcResult<ProjectSessionDefaultsState>> {
    return this.transport.callUncertain(
      { type: 'project-session-defaults.reset.request', input },
      'project-session-defaults.state.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected project defaults reset response.',
      'The project defaults reset could not be confirmed. Check saved settings before trying again.',
    )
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
  async saveSessionLeadModel(
    input: SessionLeadModelSaveInput,
  ): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.transport.request(
        { type: 'session-lead-model.save.request', input },
        'session-catalog.response',
        DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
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
  listUniversalSkills(input: ListUniversalSkillsInput, remoteRestricted = false) {
    return this.transport.callResult(
      {
        type: 'universal-skills.list.request',
        input: { ...input, offset: input.offset ?? 0 },
        remoteRestricted,
      },
      'universal-skills.list.response',
      ...SKILL_REPLY,
    )
  }
  readUniversalSkillPreview(
    input: ReadUniversalSkillPreviewInput,
    remoteRestricted = false,
    callerKey?: string,
  ) {
    return this.transport.callResult(
      {
        type: 'universal-skill-preview.read.request',
        callerKey,
        input: { ...input, activeFile: input.activeFile ?? 'SKILL.md' },
        remoteRestricted,
      },
      'universal-skill-preview.read.response',
      ...SKILL_REPLY,
    )
  }
  setUniversalSkillEnabled(input: SetUniversalSkillEnabledInput, remoteRestricted = false) {
    return this.transport.callUncertain(
      { type: 'universal-skill.set-enabled.request', input, remoteRestricted },
      'universal-skill.set-enabled.response',
      ...SKILL_REPLY,
    )
  }
  approveUniversalSkill(input: ApproveUniversalSkillInput, remoteRestricted = false) {
    return this.transport.callUncertain(
      { type: 'universal-skill.approve.request', input, remoteRestricted },
      'universal-skill.approve.response',
      ...SKILL_REPLY,
    )
  }
  readSkillChangeProposal(input: ReadSkillChangeProposalInput, remoteRestricted = false) {
    return this.transport.callResult(
      { type: 'universal-skill-proposal.read.request', input, remoteRestricted },
      'universal-skill-proposal.read.response',
      SKILL_OPERATION_TIMEOUT_MS,
      'Unexpected Skill proposal reply.',
    )
  }
  resolveSkillChangeProposal(input: ResolveSkillChangeProposalInput, remoteRestricted = false) {
    return this.transport.callUncertain(
      { type: 'universal-skill-proposal.resolve.request', input, remoteRestricted },
      'universal-skill-proposal.resolve.response',
      SKILL_OPERATION_TIMEOUT_MS,
      'Unexpected Skill proposal reply.',
    )
  }
  deleteUniversalSkill(input: DeleteUniversalSkillInput, remoteRestricted = false) {
    return this.transport.callUncertain(
      { type: 'universal-skill.delete.request', input, remoteRestricted },
      'universal-skill.delete.response',
      ...SKILL_REPLY,
    )
  }
  createBlankUniversalSkill(input: CreateBlankUniversalSkillInput, remoteRestricted = false) {
    return this.transport.callUncertain(
      { type: 'universal-skill.create-blank.request', input, remoteRestricted },
      'universal-skill.create-blank.response',
      ...SKILL_REPLY,
    )
  }
  inspectRemoteSkillUrl(input: InspectRemoteSkillUrlInput, remoteRestricted = false) {
    return this.transport.callResult(
      { type: 'universal-skill-import.inspect-remote.request', input, remoteRestricted },
      'universal-skill-import.inspect-remote.response',
      ...SKILL_REPLY,
    )
  }
  inspectLocalSkillDirectory(input: InspectLocalSkillDirectoryInput, remoteRestricted = false) {
    return this.transport.callResult(
      { type: 'universal-skill-import.inspect-local.request', input, remoteRestricted },
      'universal-skill-import.inspect-local.response',
      ...SKILL_REPLY,
    )
  }
  readSkillImportReviewFile(input: ReadSkillImportReviewFileInput, remoteRestricted = false) {
    return this.transport.callResult(
      { type: 'universal-skill-import.read-file.request', input, remoteRestricted },
      'universal-skill-import.read-file.response',
      ...SKILL_REPLY,
    )
  }
  installReviewedSkill(input: InstallReviewedSkillInput, remoteRestricted = false) {
    return this.transport.callUncertain(
      { type: 'universal-skill-import.install.request', input, remoteRestricted },
      'universal-skill-import.install.response',
      ...SKILL_REPLY,
    )
  }
  discardSkillImportReview(input: DiscardSkillImportReviewInput, remoteRestricted = false) {
    return this.transport.callUncertain(
      { type: 'universal-skill-import.discard.request', input, remoteRestricted },
      'universal-skill-import.discard.response',
      ...SKILL_REPLY,
    )
  }
  readSkillCatalog(input: SkillCatalogRead, remoteRestricted?: boolean) {
    return this.transport.callResult(
      {
        type: 'skills.read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'skills.page.response',
      ...SKILL_REPLY,
    )
  }
  readSkillDocument(input: SkillDocumentRead, remoteRestricted?: boolean, callerKey?: string) {
    return this.transport.callResult(
      {
        type: 'skill-document.read.request',
        input,
        callerKey,
        remoteRestricted,
      },
      'skill-document.read.response',
      ...SKILL_REPLY,
    )
  }
  cancelSkillDocument(requestId: string, callerKey?: string) {
    return this.transport.callResult(
      { type: 'skill-document.cancel.request', input: { requestId }, callerKey },
      'skill-document.cancel.response',
      12_000,
      'Unexpected Skill document cancellation.',
    )
  }
  actOnCollaboration(input: CollaborationActionInput, remoteRestricted = false) {
    return this.transport.callPatch(
      { type: 'collaboration.action.request', input, remoteRestricted },
      COLLABORATION_ACTION_TIMEOUT_MS[input.action],
    )
  }
  respondRoleDelegation(input: RoleDelegationRespondInput): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'delegation.respond.request', input },
      CONVERSATION_SEND_TIMEOUT_MS,
    )
  }
  revokeDelegationPolicy(
    input: RevokeDelegationPolicyInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'delegation.policy.revoke.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  resolveLeadHandoffProposal(
    input: ResolveLeadHandoffProposalInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.resolve-lead-handoff.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  getConversation(
    input: ConversationGetInput,
    remoteRestricted?: true,
  ): Promise<RpcResult<ConversationPage>> {
    return this.transport.callResult(
      {
        type: 'conversation.get.request',
        input,
        ...(remoteRestricted ? { remoteRestricted } : {}),
      },
      'conversation.page.response',
      CONVERSATION_READ_IPC_TIMEOUT_MS,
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
    ...[input, ownerKey, remoteRestricted]: SendArgs<ConversationSendInput>
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      {
        type: 'conversation.send.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
        ...(ownerKey ? { ownerKey } : {}),
      },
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
  recoverOccupiedNativeContext(
    input: RecoverOccupiedContextInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.recover-occupied-context.request', input },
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
  resolveReturnedInput(
    input: ConversationReturnedInputActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      { type: 'conversation.returned-input.request', input },
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
  }
  getSessionUsage(input: SessionUsageGetInput): Promise<RpcResult<SessionUsageSnapshot>> {
    return this.transport.callResult(
      { type: 'conversation.usage.get.request', input },
      'conversation.usage.get.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected session usage response.',
    )
  }
  respondLoopBreaker(input: LoopBreakerActionInput): Promise<RpcResult<LoopBreakerActionResult>> {
    return this.transport.callResult(
      { type: 'conversation.breaker.respond.request', input },
      'conversation.breaker.respond.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected loop breaker response.',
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
    remoteRestricted?: boolean,
  ): Promise<RpcResult<CommentSourceResolution>> {
    return this.transport.callResult(
      {
        type: 'comment-source.resolve.request',
        sessionId,
        commentId,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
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
    ...[input, ownerKey, remoteRestricted]: SendArgs<SideChatSyncMainInput>
  ): Promise<RpcResult<SideChatSyncMainReceipt>> {
    return this.transport.callUncertain(
      {
        type: 'side-chat.sync-main.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
        ...(ownerKey ? { ownerKey } : {}),
      },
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
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.transport.callResult(
      {
        type: 'workspace-changes.file-read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'workspace-changes.file-response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected saved preview response.',
    )
  }
  undoWorkspaceChanges(
    input: WorkspaceChangesUndoInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.transport.callPatch(
      {
        type: 'workspace-changes.undo.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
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
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionCheckpointRestoreResult>> {
    return this.transport.callUncertain(
      {
        type: 'session-checkpoints.restore.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'session-checkpoints.restore.response',
      WORKSPACE_IPC_RESTORE_TIMEOUT_MS,
      'Unexpected checkpoint restore response.',
      'Checkpoint restore timed out or disconnected before confirmation. Inspect your workspace files before retrying.',
    )
  }
  restoreAndForkSessionCheckpoint(
    input: SessionCheckpointRestoreAndForkInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>> {
    return this.transport.callUncertain(
      {
        type: 'session-checkpoints.restore-and-fork.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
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
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.transport.callResult(
      {
        type: 'session-diff.file-read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'workspace-changes.file-response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected session diff file response.',
    )
  }
  readWorkingTreeDiff(input: WorkingTreeDiffReadInput): Promise<RpcResult<WorkingTreeDiffPage>> {
    return this.transport.callResult(
      { type: 'working-tree-diff.read.request', input },
      'working-tree-diff.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected working tree diff response.',
    )
  }
  readWorkingTreeDiffFile(
    input: WorkingTreeDiffFileReadInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.transport.callResult(
      {
        type: 'working-tree-diff.file-read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'workspace-changes.file-response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected working tree diff file response.',
    )
  }
  getPreferredEditor(): Promise<RpcResult<PersistableExternalEditorId | null>> {
    return this.transport.callResult(
      { type: 'preferred-editor.get.request' },
      'preferred-editor.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected preferred editor response.',
    )
  }
  setPreferredEditor(
    input: PreferredEditorUpdateInput,
  ): Promise<RpcResult<PersistableExternalEditorId | null>> {
    return this.transport.callResult(
      { type: 'preferred-editor.set.request', input },
      'preferred-editor.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected preferred editor response.',
    )
  }
  resolveExternalEditorRoot(
    input: ExternalEditorTargetRootInput,
  ): Promise<RpcResult<ExternalEditorTargetRootResult>> {
    return this.transport.callResult(
      { type: 'external-editor.resolve-root.request', input },
      'external-editor.resolve-root.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected external editor root response.',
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
  inspectMainForWorktreePromotion(
    input: SessionWorktreeInspectMainInput,
  ): Promise<RpcResult<SessionWorktreeMainInspection>> {
    return this.transport.callResult(
      { type: 'session-worktree.inspect-main.request', input },
      'session-worktree.inspect-main.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected Main inspection response.',
    )
  }
  inspectWorktreeForExit(
    input: SessionWorktreeInspectExitInput,
  ): Promise<RpcResult<SessionWorktreeExitInspection>> {
    return this.transport.callResult(
      { type: 'session-worktree.inspect-exit.request', input },
      'session-worktree.inspect-exit.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected worktree exit inspection response.',
    )
  }
  bindSessionWorktree(
    input: SessionWorktreeBindInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionWorktreeMutationResult>> {
    return this.transport.callUncertain(
      {
        type: 'session-worktree.bind.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'session-worktree.bind.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected session worktree response.',
      'Worktree switch timed out before confirmation. Refresh the Session before retrying.',
    )
  }
  recreateSessionWorktree(
    input: SessionWorktreeRecreateInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionWorktreeMutationResult>> {
    return this.transport.callUncertain(
      {
        type: 'session-worktree.recreate.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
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
  commitWorktree(
    input: WorktreeCommitInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorktreeCommitResult>> {
    return this.transport.callUncertain(
      {
        type: 'worktree-delivery.commit.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'worktree-delivery.commit.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected worktree commit response.',
      'Commit timed out before confirmation. Recheck status before retrying.',
    )
  }
  squashMergeWorktree(
    input: WorktreeSquashMergeInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorktreeSquashMergeResult>> {
    return this.transport.callUncertain(
      {
        type: 'worktree-delivery.squash-merge.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'worktree-delivery.squash-merge.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected squash merge response.',
      'Squash merge timed out before confirmation. Recheck status before retrying.',
    )
  }
  undoWorktreeMerge(
    input: WorktreeUndoMergeInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorktreeUndoMergeResult>> {
    return this.transport.callUncertain(
      {
        type: 'worktree-delivery.undo-merge.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'worktree-delivery.undo-merge.response',
      WORKTREE_IPC_TIMEOUT_MS,
      'Unexpected undo merge response.',
      'Undo merge timed out before confirmation. Recheck status before retrying.',
    )
  }

  // ── Terminals & Tracked Mirror ──────────────────────────────────────────
  async listTerminals(
    input: TerminalListInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalListResult>> {
    const result = await this.transport.callResult(
      { type: 'terminal.list.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'terminal.list.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal list response.',
    )
    if (result.ok && !ownerKey) {
      this.terminalMirror.syncProjectList(input.projectId, result.value.terminals)
    }
    return result
  }
  createTerminal(
    input: TerminalCreateInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalSummary>> {
    return this.transport.callUncertain(
      { type: 'terminal.create.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'terminal.create.response',
      6_000,
      'Unexpected terminal create response.',
      'Terminal creation result is uncertain. Refresh terminals before retrying.',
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
  writeTerminal(
    input: TerminalWriteInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalWriteResult>> {
    return this.transport.callUncertain(
      { type: 'terminal.write.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'terminal.write.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal write response.',
      'Terminal input delivery is uncertain; check terminal output before retrying.',
    )
  }
  resizeTerminal(
    input: TerminalResizeInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalResizeResult>> {
    return this.transport.callUncertain(
      { type: 'terminal.resize.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'terminal.resize.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal resize response.',
      'Terminal resize result is uncertain. Refresh terminal state to confirm geometry.',
    )
  }
  async closeTerminal(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>> {
    const result = await this.transport.callUncertain(
      { type: 'terminal.close.request', input },
      'terminal.close.response',
      6_000,
      'Unexpected terminal close response.',
      'Terminal close result is uncertain. Check open terminals before retrying.',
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
  readRemoteTerminalView(
    input: TerminalRemoteViewInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalRemoteViewResult>> {
    return this.transport.callResult(
      { type: 'terminal.remote-view.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'terminal.remote-view.response',
      15_000,
      'Unexpected remote terminal view response.',
    )
  }
  claimTerminalControl(
    input: TerminalClaimControlInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalClaimControlResult>> {
    return this.transport.callUncertain(
      { type: 'terminal.claim-control.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'terminal.claim-control.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal claim control response.',
      'Terminal control takeover result is uncertain. Refresh terminal state before retrying.',
    )
  }
  releaseRemoteTerminalControl(
    input: TerminalReleaseRemoteControlInput,
  ): Promise<RpcResult<TerminalReleaseRemoteControlResult>> {
    return this.transport.callResult(
      { type: 'terminal.release-remote-control.request', input },
      'terminal.release-remote-control.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected release remote terminal control response.',
    )
  }
  readTerminalTail(input: TerminalTailReadInput): Promise<RpcResult<TerminalTailReadResult>> {
    return this.transport.callResult(
      { type: 'terminal.tail.request', input },
      'terminal.tail.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected terminal tail response.',
    )
  }
  listProjectScripts(input: ProjectScriptsListInput): Promise<RpcResult<ProjectScriptsListResult>> {
    return this.transport.callResult(
      { type: 'project-scripts.list.request', input },
      'project-scripts.list.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected project scripts response.',
    )
  }
  saveProjectScript(input: ProjectScriptSaveInput): Promise<RpcResult<ProjectScript>> {
    return this.transport.callResult(
      { type: 'project-scripts.save.request', input },
      'project-scripts.save.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected save project script response.',
    )
  }
  deleteProjectScript(
    input: ProjectScriptDeleteInput,
  ): Promise<RpcResult<ProjectScriptDeleteResult>> {
    return this.transport.callResult(
      { type: 'project-scripts.delete.request', input },
      'project-scripts.delete.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected delete project script response.',
    )
  }
  reorderProjectScripts(
    input: ProjectScriptReorderInput,
  ): Promise<RpcResult<ProjectScriptsListResult>> {
    return this.transport.callResult(
      { type: 'project-scripts.reorder.request', input },
      'project-scripts.reorder.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected reorder project scripts response.',
    )
  }
  previewPackageJsonScripts(
    input: ProjectScriptPackageJsonPreviewInput,
  ): Promise<RpcResult<ProjectScriptPackageJsonPreviewResult>> {
    return this.transport.callResult(
      { type: 'project-scripts.preview-package-json.request', input },
      'project-scripts.preview-package-json.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
      'Unexpected package.json preview response.',
    )
  }
  runProjectScript(
    input: ProjectScriptRunInput,
    ownerKey?: string,
  ): Promise<RpcResult<ProjectScriptRunResult>> {
    return this.transport.callUncertain(
      { type: 'project-scripts.run.request', input, ...(ownerKey ? { ownerKey } : {}) },
      'project-scripts.run.response',
      10_000,
      'Unexpected run project script response.',
      'Project script start result is uncertain. Check open terminals before retrying.',
    )
  }
  getTrackedTerminal(terminalId: string): TerminalSummary | undefined {
    return this.terminalMirror.get(terminalId)
  }
  trackedOpenTerminalCount(): number {
    return this.terminalMirror.trackedOpenTerminalCount()
  }
  resolveWorkspaceSearchHit(
    input: WorkspaceSearchResolveInput,
  ): Promise<RpcResult<WorkspaceSearchResolution>> {
    return this.transport.callResult(
      { type: 'workspace-search.resolve.request', input },
      'workspace-search.resolve.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected workspace search target response.',
    )
  }
  searchWorkspace(
    input: WorkspaceSearchInput,
    remoteRestricted?: true,
  ): Promise<RpcResult<WorkspaceSearchResult>> {
    return this.transport.callResult(
      {
        type: 'workspace-search.query.request',
        input,
        ...(remoteRestricted ? { remoteRestricted } : {}),
      },
      'workspace-search.query.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected workspace search response.',
    )
  }
  searchWorkspaceFiles(
    input: WorkspaceFileSearchInput,
  ): Promise<RpcResult<WorkspaceFileSearchResult>> {
    return this.transport.callResult(
      { type: 'workspace-search.files.request', input },
      'workspace-search.files.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected workspace file search response.',
    )
  }
  searchConversationMentions(
    input: ConversationMentionSearchInput,
  ): Promise<RpcResult<ConversationMentionSearchResult>> {
    return this.transport.callResult(
      { type: 'workspace-search.conversations.request', input },
      'workspace-search.conversations.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected conversation mention search response.',
    )
  }
  readConversationMentionPreview(
    input: ConversationMentionPreviewInput,
  ): Promise<RpcResult<ConversationMentionPreviewResult>> {
    return this.transport.callResult(
      { type: 'workspace-search.conversation-preview.request', input },
      'workspace-search.conversation-preview.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected conversation preview response.',
    )
  }

  // ── Private Helpers ─────────────────────────────────────────────────────
  getLocalTelemetrySessionState(
    input: LocalTelemetrySessionStateInput,
  ): Promise<RpcResult<LocalTelemetrySessionState>> {
    return this.transport.callResult(
      { type: 'local-telemetry.session-state.request', input },
      'local-telemetry.session-state.response',
      LOCAL_TELEMETRY_SESSION_STATE_TIMEOUT_MS,
      'Invalid local telemetry session state response.',
    )
  }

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
