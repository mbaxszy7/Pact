import { z } from 'zod'

import type {
  DiagnosticStatus,
  RendererFault,
  TranscriptScrollDiagnosticInput,
} from './diagnostics.js'
import type {
  ClientEnvironment,
  WebSession,
  RemoteControlActivateHostInput,
  RemoteControlDeviceIdInput,
  RemoteControlHostEnabledInput,
  RemoteControlPairWithHostInput,
  RemoteControlSasConfirmInput,
  RemoteControlSidebarOrderInput,
  RemoteControlStatus,
  RemoteControlTerminalAccessInput,
  RemoteHostCatalogEvent,
  RemoteHostCatalogSnapshot,
  RemoteRelaySettingsInput,
} from './remote-control.js'

import {
  commentDraftRemoveInputSchema,
  commentDraftSaveInputSchema,
  commentSourceResolutionSchema,
  type CommentDraftRemoveInput,
  type CommentDraftSaveInput,
  type CommentSourceResolution,
} from './anchored-comments.js'
import {
  updateStoredStateSchema,
  updatePreferencesInputSchema,
  updateNoticeInputSchema,
  updateNoticeResultSchema,
  type UpdateState,
  type UpdatePreferencesInput,
} from './app-updates.js'
import { collaborationActionInputSchema } from './collaboration.js'
import {
  moveSessionGroupInputSchema,
  dissolveSessionGroupInputSchema,
  setSessionGroupInputSchema,
  sessionGroupMutationSchema,
  sessionCreationPrepareInputSchema,
  sessionCreateInputSchema,
  sessionSettingsInputSchema,
  type SessionRestoreInput,
  sessionRestoreInputSchema,
  sessionArchiveInputSchema,
  sessionSidebarHiddenInputSchema,
  sessionPinInputSchema,
  sessionRenameInputSchema,
  sessionMarkReadInputSchema,
  sessionSettingsEditorStateSchema,
  sessionSettingsSaveResultSchema,
  sessionSettingsSaveInputSchema,
  sessionPermissionSaveInputSchema,
  sessionSpeedSaveInputSchema,
  sessionLeadModelSaveInputSchema,
  sessionForkInputSchema,
  sessionForkResultSchema,
  conversationQueueActionInputSchema,
  conversationQueueReturnInputSchema,
  conversationQueueEnabledInputSchema,
  conversationInterestsSchema,
  sessionNotificationEventSchema,
  conversationGetInputSchema,
  conversationPageSchema,
  conversationPatchSchema,
  conversationInputWriteSchema,
  conversationInputStateSchema,
  conversationSendInputSchema,
  conversationReturnedInputActionSchema,
  conversationStopInputSchema,
  recoverOccupiedContextInputSchema,
  projectFileReadInputSchema,
  projectFileSchema,
  projectImageReadInputSchema,
  utilityProjectImageSchema,
  workspaceChangeFilePreviewSchema,
  appearanceSettingsSchema,
  appearanceSettingsUpdateSchema,
  appearanceSettingsResetSchema,
  type MoveSessionGroupInput,
  type DissolveSessionGroupInput,
  type SetSessionGroupInput,
  type SessionGroupMutation,
  type SessionCreateInput,
  type SessionSidebarHiddenInput,
  type SessionPinInput,
  type SessionRenameInput,
  type SessionMarkReadInput,
  type SessionSettingsEditorState,
  type SessionSettingsSaveResult,
  type SessionSettingsSaveInput,
  type SessionPermissionSaveInput,
  type SessionSpeedSaveInput,
  type SessionLeadModelSaveInput,
  type SessionForkInput,
  type SessionForkResult,
  sessionCheckpointRestoreAndForkInputSchema,
  sessionCheckpointRestoreAndForkResultSchema,
  sessionWorktreeMutationResultSchema,
  type SessionCheckpointRestoreAndForkInput,
  type SessionCheckpointRestoreAndForkResult,
  type SessionWorktreeMutationResult,
  type ConversationQueueActionInput,
  type ConversationQueueReturnInput,
  type ConversationQueueEnabledInput,
  type SessionReminderState,
  type SessionReminderAction,
  type SessionReminderActionResult,
  type ConversationGetInput,
  type ConversationPage,
  type ConversationPatch,
  type ConversationInputWrite,
  type ConversationInputState,
  type ConversationSendInput,
  type ConversationReturnedInputActionInput,
  type ConversationStopInput,
  type RecoverOccupiedContextInput,
  type ProjectFileReadInput,
  type ProjectFile,
  type ProjectImageReadInput,
  type ProjectImage,
  type LocalFileRevealInput,
  type LocalFileRevealResult,
  type LocalHtmlBrowserOpenInput,
  type LocalHtmlBrowserOpenResult,
  type WorkspaceChangeFilePreview,
  type AppearanceSettingsUpdate,
  type AppearanceSettingsReset,
  type AppearanceSnapshot,
} from './conversation-contracts.js'
import {
  conversationMentionPreviewInputSchema,
  conversationMentionPreviewResultSchema,
  conversationMentionSearchInputSchema,
  conversationMentionSearchResultSchema,
  type ConversationMentionPreviewInput,
  type ConversationMentionPreviewResult,
  type ConversationMentionSearchInput,
  type ConversationMentionSearchResult,
} from './conversation-mentions.js'
import {
  externalEditorTargetRootInputSchema,
  externalEditorTargetRootResultSchema,
  persistableExternalEditorIdSchema,
  preferredEditorUpdateInputSchema,
  type ExternalEditorListInput,
  type ExternalEditorListResult,
  type ExternalEditorOpenInput,
  type ExternalEditorOpenResult,
} from './external-editors.js'
import {
  conversationImagesSchema,
  imageWriteInputSchema,
  imageWriteStateSchema,
  imageReadInputSchema,
  imageReadPartSchema,
} from './images.js'
import {
  rpcResultSchema,
  runtimeHealthSchema,
  type RpcResult,
  type AppInfo,
  type MonacoIpcObservation,
  type RuntimeHealth,
} from './ipc-and-health.js'
import {
  localTelemetrySessionStateInputSchema,
  localTelemetrySessionStateSchema,
  type LocalTelemetryAnalysisEvent,
  type LocalTelemetryCancelInput,
  type LocalTelemetryCapturePrompt,
  type LocalTelemetryPrepareCaptureInput,
  type LocalTelemetryRevealInput,
  type LocalTelemetrySaveInput,
  type LocalTelemetrySaveResult,
  type LocalTelemetryStateSnapshot,
  type LocalTelemetryStatus,
} from './local-telemetry.js'
import {
  localeSettingsSchema,
  localeUpdateInputSchema,
  type LocaleSnapshot,
  type LocaleUpdateInput,
} from './locale.js'
import {
  nativePermissionRespondInputSchema,
  type NativePermissionRespondInput,
} from './native-permissions.js'
import {
  nativePresenceSnapshotSchema,
  nativePresenceVersionSchema,
  nativeSessionRowSchema,
  NATIVE_MENU_ITEMS,
  nativeAttentionReadInputSchema,
  nativeAttentionPageSchema,
  nativeSessionResolveInputSchema,
  nativeSessionOpenInputSchema,
  nativeJumpListSuppressionInputSchema,
  nativeSessionOpenedResultSchema,
  nativeJumpListSuppressionResultSchema,
  nativeQuitOperationInputSchema,
  nativeQuitPreparationSchema,
  nativeQuitCancelledResultSchema,
  type NativePresenceVersion,
  type NativeAttentionReadInput,
  type NativeAttentionPage,
  type NativeSessionResolveInput,
  type NativeSessionOpenInput,
  type NativeQuitState,
  type NativeQuitDecisionInput,
  type NativeNavigationIntent,
  type NativeNavigationAckInput,
} from './native-presence.js'
import {
  nativeInputReadSchema,
  nativeInputRespondSchema,
  nativeInteractionDetailsSchema,
  type NativeInputRead,
  type NativeInputRespond,
  type NativeInteractionDetails,
} from './native-user-input.js'
import {
  loopBreakerActionInputSchema,
  loopBreakerActionResultSchema,
  sessionUsageGetInputSchema,
  sessionUsageSnapshotSchema,
  type LoopBreakerActionInput,
  type LoopBreakerActionResult,
  type SessionUsageGetInput,
  type SessionUsageSnapshot,
} from './observability.js'
import {
  projectScriptDeleteInputSchema,
  projectScriptDeleteResultSchema,
  projectScriptPackageJsonPreviewInputSchema,
  projectScriptPackageJsonPreviewResultSchema,
  projectScriptReorderInputSchema,
  projectScriptRunInputSchema,
  projectScriptRunResultSchema,
  projectScriptSaveInputSchema,
  projectScriptSchema,
  projectScriptsListInputSchema,
  projectScriptsListResultSchema,
  terminalTailReadInputSchema,
  terminalTailReadResultSchema,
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
  type TerminalTailReadInput,
  type TerminalTailReadResult,
} from './project-scripts.js'
import {
  providerUsageCancelResultSchema,
  providerUsageReadInputSchema,
  providerUsageReadyResultSchema,
  providerUsageReleaseOwnerInputSchema,
  providerUsageSnapshotSchema,
  providerUsageUtilityCancelInputSchema,
  providerUsageUtilityRefreshInputSchema,
  type ProviderUsageCancelInput,
  type ProviderUsageCancelResult,
  type ProviderUsageReadInput,
  type ProviderUsageRefreshInput,
  type ProviderUsageSnapshot,
} from './provider-usage.js'
import {
  revokeDelegationPolicyInputSchema,
  roleDelegationRespondInputSchema,
  type RevokeDelegationPolicyInput,
  type RoleDelegationRespondInput,
} from './roles.js'
import {
  runtimePreparationSchema,
  runtimePreparationGetInputSchema,
  runtimePreparationInvalidatedEventSchema,
  type RuntimePreparationInvalidatedEvent,
  runtimeExecutablePathUpdateSchema,
  runtimeAgentEnabledUpdateSchema,
  runtimeExecutablePathResetSchema,
  type RuntimeAgentEnabledUpdate,
  type RuntimeExecutablePathReset,
  defaultSessionSettingsStateSchema,
  defaultSessionSettingsGetInputSchema,
  defaultSessionSettingsEditorStateSchema,
  defaultSessionSettingsSaveInputSchema,
  projectSessionDefaultsStateSchema,
  projectSessionDefaultsEditorStateSchema,
  projectSessionDefaultsGetInputSchema,
  projectSessionDefaultsSaveInputSchema,
  projectSessionDefaultsResetInputSchema,
  projectCatalogStateSchema,
  projectDirectoryAddInputSchema,
  projectArchiveInputSchema,
  projectContextInputSchema,
  projectContextSchema,
  projectNameChangeSchema,
  sessionCatalogPageInputSchema,
  sessionCatalogChangeSchema,
  sessionCatalogReplySchema,
  sessionPageInputSchema,
  sessionPageSchema,
  sessionGroupPageInputSchema,
  sessionGroupPageSchema,
  sessionGroupDetailInputSchema,
  sessionGroupDetailSchema,
  sessionMembershipInputSchema,
  sessionMembershipSchema,
  locateSessionNavigationInputSchema,
  locatedSessionNavigationSchema,
  sessionCreationStateInputSchema,
  sessionCreationStateSchema,
  createSessionGroupInputSchema,
  updateSessionGroupInputSchema,
  type RuntimeAgentId,
  type RuntimePreparation,
  type RuntimePreparationGetInput,
  type DefaultSessionSettingsState,
  type RequestedAgentsInput,
  type DefaultSessionSettingsEditorState,
  type DefaultSessionSettingsSaveInput,
  type ProjectSessionDefaultsState,
  type ProjectSessionDefaultsEditorState,
  type ProjectSessionDefaultsGetInput,
  type ProjectSessionDefaultsSaveInput,
  type ProjectSessionDefaultsResetInput,
  type ProjectCatalogState,
  type ProjectContextInput,
  type ProjectContext,
  type ProjectNameChange,
  type SessionCatalogCursor,
  type SessionCatalogPage,
  type SessionCatalogChange,
  type SessionPageInput,
  type SessionPage,
  type SessionGroupPageInput,
  type SessionGroupPage,
  type SessionGroupDetailInput,
  type SessionGroupDetail,
  type SessionMembershipInput,
  type SessionMembership,
  type LocateSessionNavigationInput,
  type LocatedSessionNavigation,
  type SessionCreationStateInput,
  type SessionCreationState,
  type CreateSessionGroupInput,
  type UpdateSessionGroupInput,
} from './runtime-and-sessions.js'
import {
  workspaceFileSearchInputSchema,
  workspaceFileSearchResultSchema,
  workspaceSearchResolveInputSchema,
  workspaceSearchResolutionSchema,
  type WorkspaceSearchResolveInput,
  type WorkspaceSearchResolution,
  workspaceSearchInputSchema,
  workspaceSearchResultSchema,
  type WorkspaceFileSearchInput,
  type WorkspaceFileSearchResult,
  type WorkspaceSearchInput,
  type WorkspaceSearchResult,
} from './search.js'
import {
  resolveLeadHandoffProposalInputSchema,
  sessionDeleteConfirmInputSchema,
  sessionDeletePrepareInputSchema,
  sessionDeletePreviewSchema,
  sessionDeleteReceiptSchema,
  type ResolveLeadHandoffProposalInput,
  type SessionDeleteConfirmInput,
  type SessionDeletePrepareInput,
  type SessionDeletePreview,
  type SessionDeleteReceipt,
} from './session-control.js'
import {
  projectWorktreeListInputSchema,
  projectWorktreeOverviewSchema,
  sessionWorktreeInspectMainInputSchema,
  sessionWorktreeInspectExitInputSchema,
  sessionWorktreeMainInspectionSchema,
  sessionWorktreeExitInspectionSchema,
  sessionWorktreeBindInputSchema,
  sessionWorktreeRecreateInputSchema,
  worktreeCommitInputSchema,
  worktreeCommitResultSchema,
  worktreeDeliveryInspectInputSchema,
  worktreeDeliveryStatusSchema,
  worktreeSquashMergeInputSchema,
  worktreeSquashMergeResultSchema,
  worktreeUndoMergeInputSchema,
  worktreeUndoMergeResultSchema,
  type ProjectWorktreeListInput,
  type ProjectWorktreeOverview,
  type SessionWorktreeArchiveDisposition,
  type SessionWorktreeInspectMainInput,
  type SessionWorktreeInspectExitInput,
  type SessionWorktreeMainInspection,
  type SessionWorktreeExitInspection,
  type SessionWorktreeBindInput,
  type SessionWorktreeRecreateInput,
  type WorktreeCommitInput,
  type WorktreeCommitResult,
  type WorktreeDeliveryInspectInput,
  type WorktreeDeliveryStatus,
  type WorktreeSquashMergeInput,
  type WorktreeSquashMergeResult,
  type WorktreeUndoMergeInput,
  type WorktreeUndoMergeResult,
} from './session-worktrees.js'
import {
  createSideChatInputSchema,
  createSideChatReceiptSchema,
  discardEmptySideChatInputSchema,
  discardEmptySideChatResultSchema,
  listSideChatsInputSchema,
  listSideChatsPageSchema,
  readSideChatReceiptInputSchema,
  sideChatSyncMainInputSchema,
  sideChatSyncMainReceiptSchema,
  type CreateSideChatInput,
  type CreateSideChatReceipt,
  type DiscardEmptySideChatInput,
  type DiscardEmptySideChatResult,
  type ListSideChatsInput,
  type ListSideChatsPage,
  type ReadSideChatReceiptInput,
  type SideChatSyncMainInput,
  type SideChatSyncMainReceipt,
} from './side-chats.js'
import {
  skillCatalogReadSchema,
  listUniversalSkillsInputSchema,
  readUniversalSkillPreviewInputSchema,
  setUniversalSkillEnabledInputSchema,
  approveUniversalSkillInputSchema,
  readSkillChangeProposalInputSchema,
  skillChangeProposalDetailSchema,
  resolveSkillChangeProposalInputSchema,
  resolveSkillChangeProposalResultSchema,
  deleteUniversalSkillInputSchema,
  createBlankUniversalSkillInputSchema,
  inspectRemoteSkillUrlInputSchema,
  inspectLocalSkillDirectoryInputSchema,
  readSkillImportReviewFileInputSchema,
  installReviewedSkillInputSchema,
  discardSkillImportReviewInputSchema,
  deleteUniversalSkillResultSchema,
  discardSkillImportReviewResultSchema,
  listUniversalSkillsResultSchema,
  readSkillImportReviewFileResultSchema,
  universalSkillSchema,
  universalSkillDocumentSchema,
  universalSkillImportReviewSchema,
  skillCatalogPageSchema,
  skillDocumentReadSchema,
  skillDocumentSchema,
} from './skills.js'
import {
  MAX_TOTAL_TERMINALS,
  terminalClaimControlInputSchema,
  terminalClaimControlResultSchema,
  terminalCloseInputSchema,
  terminalCloseResultSchema,
  terminalCreateInputSchema,
  terminalListInputSchema,
  terminalListResultSchema,
  terminalOutputEventSchema,
  terminalReleaseRemoteControlInputSchema,
  terminalReleaseRemoteControlResultSchema,
  terminalRemoteViewInputSchema,
  terminalRemoteViewResultSchema,
  terminalResizeInputSchema,
  terminalResizeResultSchema,
  terminalSnapshotInputSchema,
  terminalSnapshotResultSchema,
  terminalStateEventSchema,
  terminalSummarySchema,
  terminalVisibilityInputSchema,
  terminalVisibilityResultSchema,
  terminalWriteInputSchema,
  terminalWriteResultSchema,
  type RemoteTerminalCapabilities,
  type TerminalAckOutputInput,
  type TerminalAckOutputResult,
  type TerminalClaimControlInput,
  type TerminalClaimControlResult,
  type TerminalCloseInput,
  type TerminalCloseResult,
  type TerminalCreateInput,
  type TerminalLastExitNotice,
  type TerminalListInput,
  type TerminalListResult,
  type TerminalOutputEvent,
  type TerminalReleaseProjectViewsInput,
  type TerminalReleaseProjectViewsResult,
  type TerminalRemoteViewInput,
  type TerminalRemoteViewResult,
  type TerminalResizeInput,
  type TerminalResizeResult,
  type TerminalSnapshotInput,
  type TerminalSnapshotResult,
  type TerminalStateEvent,
  type TerminalSubscribeInput,
  type TerminalSubscribeResult,
  type TerminalSummary,
  type TerminalUnsubscribeInput,
  type TerminalUnsubscribeResult,
  type TerminalWriteInput,
  type TerminalWriteResult,
} from './terminal.js'
import {
  codeReviewRequests,
  codeReviewResponses,
  type CodeReviewBridge,
} from './utility-code-review-protocol.js'
import {
  workspaceArchivePrepareInputSchema,
  workspaceArchiveOperationInputSchema,
  workspaceArchivePreviewSchema,
  workspaceArchiveReceiptSchema,
  type WorkspaceArchivePrepareInput,
  type WorkspaceArchiveOperationInput,
  type WorkspaceArchivePreview,
  type WorkspaceArchiveReceipt,
} from './workspace-archive.js'
import {
  sessionCheckpointRestoreInputSchema,
  sessionCheckpointRestorePreviewInputSchema,
  sessionCheckpointRestorePreviewSchema,
  sessionCheckpointRestoreResultSchema,
  sessionCheckpointsListInputSchema,
  sessionCheckpointsListSchema,
  sessionDiffFileReadInputSchema,
  sessionDiffPageSchema,
  sessionDiffReadInputSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffPageSchema,
  workingTreeDiffReadInputSchema,
  workspaceChangeFileReadInputSchema,
  workspaceChangesReadInputSchema,
  workspaceChangesPageSchema,
  workspaceChangesUndoInputSchema,
  type SessionCheckpointRestoreInput,
  type SessionCheckpointRestorePreview,
  type SessionCheckpointRestorePreviewInput,
  type SessionCheckpointRestoreResult,
  type SessionCheckpointsList,
  type SessionCheckpointsListInput,
  type SessionDiffFileReadInput,
  type SessionDiffPage,
  type SessionDiffReadInput,
  type WorkingTreeDiffFileReadInput,
  type WorkingTreeDiffPage,
  type WorkingTreeDiffReadInput,
  type WorkspaceChangeFileReadInput,
  type WorkspaceChangesReadInput,
  type WorkspaceChangesPage,
  type WorkspaceChangesUndoInput,
} from './workspace-changes.js'

const documentOwnerFields = { callerKey: z.string().min(1).max(256).optional() }
function skillRequest<const T extends string, S extends z.ZodType>(type: T, input: S) {
  return z.strictObject({
    type: z.literal(type),
    requestId: z.string().uuid(),
    input,
    remoteRestricted: z.boolean().optional(),
  })
}
function skillResponse<const T extends string, S extends z.ZodType>(type: T, value: S) {
  return z.strictObject({
    type: z.literal(type),
    requestId: z.string().uuid(),
    result: rpcResultSchema(value),
  })
}

export const utilityRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('updates.get.request'), requestId: z.string().uuid() }),
  z.strictObject({ type: z.literal('updates.check.request'), requestId: z.string().uuid() }),
  z.strictObject({
    type: z.literal('updates.preferences.request'),
    requestId: z.string().uuid(),
    input: updatePreferencesInputSchema,
  }),
  z.strictObject({
    type: z.literal('updates.notice.request'),
    requestId: z.string().uuid(),
    input: updateNoticeInputSchema,
  }),
  z.strictObject({
    type: z.literal('workspace-archive.prepare.request'),
    requestId: z.string().uuid(),
    input: workspaceArchivePrepareInputSchema,
  }),
  z.strictObject({
    type: z.literal('workspace-archive.read.request'),
    requestId: z.string().uuid(),
    input: workspaceArchiveOperationInputSchema,
  }),
  z.strictObject({
    type: z.literal('workspace-archive.cancel.request'),
    requestId: z.string().uuid(),
    input: workspaceArchiveOperationInputSchema,
  }),
  z.object({
    type: z.literal('skill-document.read.request'),
    ...documentOwnerFields,
    requestId: z.string().uuid(),
    input: skillDocumentReadSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('skill-document.cancel.request'),
    ...documentOwnerFields,
    requestId: z.string().uuid(),
    input: z.object({ requestId: z.string().uuid() }),
  }),
  z.object({
    type: z.literal('session.fork.request'),
    requestId: z.string().uuid(),
    input: sessionForkInputSchema,
  }),
  z.object({
    type: z.literal('conversation.interests.request'),
    requestId: z.string().uuid(),
    input: conversationInterestsSchema,
  }),
  z.object({
    type: z.literal('runtime.shutdown.request'),
    requestId: z.string().uuid(),
    flushDeadlineAt: z.number().finite().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  }),
  z.object({ type: z.literal('native-presence.read.request'), requestId: z.string().uuid() }),
  z.object({
    type: z.literal('native-attention.read.request'),
    requestId: z.string().uuid(),
    input: nativeAttentionReadInputSchema,
  }),
  z.object({
    type: z.literal('native-session.resolve.request'),
    requestId: z.string().uuid(),
    input: nativeSessionResolveInputSchema,
  }),
  z.object({
    type: z.literal('native-session.opened.request'),
    requestId: z.string().uuid(),
    input: nativeSessionOpenInputSchema,
  }),
  z.object({
    type: z.literal('native-jump-list.suppression.request'),
    requestId: z.string().uuid(),
    input: nativeJumpListSuppressionInputSchema,
  }),
  z.object({
    type: z.literal('native-quit.prepare.request'),
    requestId: z.string().uuid(),
    input: nativeQuitOperationInputSchema,
  }),
  z.object({
    type: z.literal('native-quit.cancel.request'),
    requestId: z.string().uuid(),
    input: nativeQuitOperationInputSchema,
  }),
  z.object({
    type: z.literal('runtime.health.request'),
    requestId: z.string().uuid(),
  }),
  z.object({
    type: z.literal('comment-draft.save.request'),
    requestId: z.string().uuid(),
    input: commentDraftSaveInputSchema,
  }),
  z.object({
    type: z.literal('comment-draft.remove.request'),
    requestId: z.string().uuid(),
    input: commentDraftRemoveInputSchema,
  }),
  z.object({
    type: z.literal('comment-source.resolve.request'),
    requestId: z.string().uuid(),
    sessionId: z.string().uuid(),
    commentId: z.string().uuid(),
    remoteRestricted: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('appearance.get.request'),
    requestId: z.string().uuid(),
  }),
  z.object({
    type: z.literal('appearance.update.request'),
    requestId: z.string().uuid(),
    input: appearanceSettingsUpdateSchema,
  }),
  z.object({
    type: z.literal('appearance.reset.request'),
    requestId: z.string().uuid(),
    input: appearanceSettingsResetSchema,
  }),
  z.strictObject({
    type: z.literal('locale.get.request'),
    requestId: z.string().uuid(),
  }),
  z.strictObject({
    type: z.literal('locale.update.request'),
    requestId: z.string().uuid(),
    input: localeUpdateInputSchema,
  }),
  z.object({
    type: z.literal('runtime-preparation.get.request'),
    requestId: z.string().uuid(),
    input: runtimePreparationGetInputSchema.optional(),
  }),
  z.object({
    type: z.literal('runtime-preparation.path.update.request'),
    requestId: z.string().uuid(),
    input: runtimeExecutablePathUpdateSchema,
  }),
  z.strictObject({
    type: z.literal('runtime-preparation.enabled.set.request'),
    requestId: z.string().uuid(),
    input: runtimeAgentEnabledUpdateSchema,
  }),
  z.strictObject({
    type: z.literal('runtime-preparation.path.reset.request'),
    requestId: z.string().uuid(),
    input: runtimeExecutablePathResetSchema,
  }),
  z.object({
    type: z.literal('default-session-settings.get.request'),
    requestId: z.string().uuid(),
    input: defaultSessionSettingsGetInputSchema.optional(),
  }),
  z.object({
    type: z.literal('default-session-settings.save.request'),
    requestId: z.string().uuid(),
    input: defaultSessionSettingsSaveInputSchema,
  }),
  z.strictObject({
    type: z.literal('provider-usage.get.request'),
    requestId: z.string().uuid(),
    input: providerUsageReadInputSchema,
  }),
  z.strictObject({
    type: z.literal('provider-usage.refresh.request'),
    requestId: z.string().uuid(),
    input: providerUsageUtilityRefreshInputSchema,
  }),
  z.strictObject({
    type: z.literal('provider-usage.cancel.request'),
    requestId: z.string().uuid(),
    input: providerUsageUtilityCancelInputSchema,
  }),
  z.strictObject({
    type: z.literal('provider-usage.release-owner.request'),
    requestId: z.string().uuid(),
    input: providerUsageReleaseOwnerInputSchema,
  }),
  z.object({
    type: z.literal('project-catalog.get.request'),
    requestId: z.string().uuid(),
  }),
  z.object({
    type: z.literal('project-context.read.request'),
    requestId: z.string().uuid(),
    input: projectContextInputSchema,
  }),
  z.object({
    type: z.literal('project-catalog.add.request'),
    requestId: z.string().uuid(),
    input: projectDirectoryAddInputSchema,
  }),
  z.object({
    type: z.literal('project-catalog.archive.request'),
    requestId: z.string().uuid(),
    input: projectArchiveInputSchema,
  }),
  z.object({
    type: z.literal('project-catalog.restore.request'),
    requestId: z.string().uuid(),
    input: projectArchiveInputSchema,
  }),
  z.object({
    type: z.literal('project-catalog.rename.request'),
    requestId: z.string().uuid(),
    input: projectNameChangeSchema,
  }),
  z.object({
    type: z.literal('session-catalog.get.request'),
    requestId: z.string().uuid(),
    input: sessionCatalogPageInputSchema,
  }),
  z.object({
    type: z.literal('session-page.get.request'),
    requestId: z.string().uuid(),
    input: sessionPageInputSchema,
  }),
  z.object({
    type: z.literal('session-groups.get.request'),
    requestId: z.string().uuid(),
    input: sessionGroupPageInputSchema,
  }),
  z.object({
    type: z.literal('session-group.get.request'),
    requestId: z.string().uuid(),
    input: sessionGroupDetailInputSchema,
  }),
  z.object({
    type: z.literal('session-membership.get.request'),
    requestId: z.string().uuid(),
    input: sessionMembershipInputSchema,
  }),
  z.object({
    type: z.literal('session-navigation.locate.request'),
    requestId: z.string().uuid(),
    input: locateSessionNavigationInputSchema,
  }),
  z.object({
    type: z.literal('session-creation.state.request'),
    requestId: z.string().uuid(),
    input: sessionCreationStateInputSchema,
  }),
  z.object({
    type: z.literal('session-group.create.request'),
    requestId: z.string().uuid(),
    input: createSessionGroupInputSchema,
  }),
  z.object({
    type: z.literal('session-group.update.request'),
    requestId: z.string().uuid(),
    input: updateSessionGroupInputSchema,
  }),
  z.object({
    type: z.literal('session-group.move.request'),
    requestId: z.string().uuid(),
    input: moveSessionGroupInputSchema,
  }),
  z.object({
    type: z.literal('session-group.dissolve.request'),
    requestId: z.string().uuid(),
    input: dissolveSessionGroupInputSchema,
  }),
  z.object({
    type: z.literal('session-group.set.request'),
    requestId: z.string().uuid(),
    input: setSessionGroupInputSchema,
  }),
  z.object({
    type: z.literal('session-creation.prepare.request'),
    requestId: z.string().uuid(),
    input: sessionCreationPrepareInputSchema,
  }),
  z.object({
    type: z.literal('session.create.request'),
    requestId: z.string().uuid(),
    input: sessionCreateInputSchema,
  }),
  z.object({
    type: z.literal('session.rename.request'),
    requestId: z.string().uuid(),
    input: sessionRenameInputSchema,
  }),
  z.object({
    type: z.literal('session.mark-read.request'),
    requestId: z.string().uuid(),
    input: sessionMarkReadInputSchema,
  }),
  z.object({
    type: z.literal('session.archive.request'),
    requestId: z.string().uuid(),
    input: sessionArchiveInputSchema,
  }),
  z.object({
    type: z.literal('session.restore.request'),
    requestId: z.string().uuid(),
    input: sessionRestoreInputSchema,
  }),
  z.strictObject({
    type: z.literal('session.delete.prepare.request'),
    requestId: z.string().uuid(),
    input: sessionDeletePrepareInputSchema,
  }),
  z.strictObject({
    type: z.literal('session.delete.confirm.request'),
    requestId: z.string().uuid(),
    input: sessionDeleteConfirmInputSchema,
  }),
  z.object({
    type: z.literal('session-sidebar-hidden.set.request'),
    requestId: z.string().uuid(),
    input: sessionSidebarHiddenInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-pin.set.request'),
    requestId: z.string().uuid(),
    input: sessionPinInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-session-defaults.get.request'),
    requestId: z.string().uuid(),
    input: projectSessionDefaultsGetInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-session-defaults.save.request'),
    requestId: z.string().uuid(),
    input: projectSessionDefaultsSaveInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-session-defaults.reset.request'),
    requestId: z.string().uuid(),
    input: projectSessionDefaultsResetInputSchema,
  }),
  z.object({
    type: z.literal('session-settings.get.request'),
    requestId: z.string().uuid(),
    input: sessionSettingsInputSchema,
  }),
  z.object({
    type: z.literal('session-settings.save.request'),
    requestId: z.string().uuid(),
    input: sessionSettingsSaveInputSchema,
  }),
  z.object({
    type: z.literal('session-permission.save.request'),
    requestId: z.string().uuid(),
    input: sessionPermissionSaveInputSchema,
  }),
  z.object({
    type: z.literal('session-speed.save.request'),
    requestId: z.string().uuid(),
    input: sessionSpeedSaveInputSchema,
  }),
  z.object({
    type: z.literal('session-lead-model.save.request'),
    requestId: z.string().uuid(),
    input: sessionLeadModelSaveInputSchema,
  }),
  z.object({
    type: z.literal('skills.cancel.request'),
    requestId: z.string().uuid(),
    input: z.object({ sessionId: z.string().uuid() }),
  }),
  skillRequest('skills.read.request', skillCatalogReadSchema),
  skillRequest('universal-skills.list.request', listUniversalSkillsInputSchema),
  skillRequest('universal-skill-preview.read.request', readUniversalSkillPreviewInputSchema).extend(
    documentOwnerFields,
  ),
  skillRequest('universal-skill.set-enabled.request', setUniversalSkillEnabledInputSchema),
  skillRequest('universal-skill.approve.request', approveUniversalSkillInputSchema),
  skillRequest('universal-skill-proposal.read.request', readSkillChangeProposalInputSchema),
  skillRequest('universal-skill-proposal.resolve.request', resolveSkillChangeProposalInputSchema),
  skillRequest('universal-skill.delete.request', deleteUniversalSkillInputSchema),
  skillRequest('universal-skill.create-blank.request', createBlankUniversalSkillInputSchema),
  skillRequest('universal-skill-import.inspect-remote.request', inspectRemoteSkillUrlInputSchema),
  skillRequest(
    'universal-skill-import.inspect-local.request',
    inspectLocalSkillDirectoryInputSchema,
  ),
  skillRequest('universal-skill-import.read-file.request', readSkillImportReviewFileInputSchema),
  skillRequest('universal-skill-import.install.request', installReviewedSkillInputSchema),
  skillRequest('universal-skill-import.discard.request', discardSkillImportReviewInputSchema),

  z.object({
    type: z.literal('conversation.image.write.request'),
    requestId: z.string().uuid(),
    input: imageWriteInputSchema,
    ownerKey: z.string().uuid(),
  }),
  z.object({
    type: z.literal('conversation.image.choose.request'),
    requestId: z.string().uuid(),
    sessionId: z.string().uuid(),
    paths: z.array(z.string().min(1).max(4096)).max(128),
    ownerKey: z.string().uuid(),
  }),
  z.object({
    type: z.literal('conversation.image.read.request'),
    requestId: z.string().uuid(),
    input: imageReadInputSchema,
    ownerKey: z.string().uuid(),
  }),
  z.object({
    type: z.literal('conversation.input.request'),
    requestId: z.string().uuid(),
    input: conversationInputWriteSchema,
    ownerKey: z.string().uuid(),
  }),
  z.object({
    type: z.literal('conversation.input.release-owner.request'),
    requestId: z.string().uuid(),
    ownerKey: z.string().uuid(),
  }),
  z.object({
    type: z.literal('conversation.get.request'),
    requestId: z.string().uuid(),
    input: conversationGetInputSchema,
    remoteRestricted: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('conversation.queue.steer.request'),
    requestId: z.string().uuid(),
    input: conversationQueueActionInputSchema,
  }),
  z.object({
    type: z.literal('conversation.queue.return.request'),
    requestId: z.string().uuid(),
    input: conversationQueueReturnInputSchema,
  }),
  z.object({
    type: z.literal('conversation.queue.remove.request'),
    requestId: z.string().uuid(),
    input: conversationQueueActionInputSchema,
  }),
  z.object({
    type: z.literal('conversation.queue.resume.request'),
    requestId: z.string().uuid(),
    input: conversationQueueActionInputSchema,
  }),
  z.object({
    type: z.literal('conversation.queue.enabled.request'),
    requestId: z.string().uuid(),
    input: conversationQueueEnabledInputSchema,
  }),
  z.object({
    type: z.literal('conversation.send.request'),
    remoteRestricted: z.boolean().optional(),
    requestId: z.string().uuid(),
    input: conversationSendInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.object({
    type: z.literal('collaboration.action.request'),
    requestId: z.string().uuid(),
    input: collaborationActionInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('delegation.respond.request'),
    requestId: z.string().uuid(),
    input: roleDelegationRespondInputSchema,
  }),
  z.object({
    type: z.literal('delegation.policy.revoke.request'),
    requestId: z.string().uuid(),
    input: revokeDelegationPolicyInputSchema,
  }),
  z.object({
    type: z.literal('conversation.resolve-lead-handoff.request'),
    requestId: z.string().uuid(),
    input: resolveLeadHandoffProposalInputSchema,
  }),
  z.object({
    type: z.literal('conversation.returned-input.request'),
    requestId: z.string().uuid(),
    input: conversationReturnedInputActionSchema,
  }),
  z.object({
    type: z.literal('native-permission.respond.request'),
    requestId: z.string().uuid(),
    input: nativePermissionRespondInputSchema,
  }),
  z.object({
    type: z.literal('native-input.read.request'),
    requestId: z.string().uuid(),
    input: nativeInputReadSchema,
  }),
  z.object({
    type: z.literal('native-input.respond.request'),
    requestId: z.string().uuid(),
    input: nativeInputRespondSchema,
  }),
  z.object({
    type: z.literal('native-input.opened.request'),
    requestId: z.string().uuid(),
    input: nativeInputReadSchema,
  }),
  z.object({
    type: z.literal('conversation.stop.request'),
    requestId: z.string().uuid(),
    input: conversationStopInputSchema,
  }),
  z.object({
    type: z.literal('conversation.recover-occupied-context.request'),
    requestId: z.string().uuid(),
    input: recoverOccupiedContextInputSchema,
  }),
  z.object({
    type: z.literal('project-file.read.request'),
    requestId: z.string().uuid(),
    input: projectFileReadInputSchema,
  }),
  z.object({
    type: z.literal('project-image.read.request'),
    requestId: z.string().uuid(),
    input: projectImageReadInputSchema,
    remoteRestricted: z.boolean().optional(),
    streamGrant: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('project-preview.cancel.request'),
    requestId: z.string().uuid(),
    input: z.object({ requestId: z.string().uuid() }),
  }),
  z.object({
    type: z.literal('workspace-changes.read.request'),
    requestId: z.string().uuid(),
    input: workspaceChangesReadInputSchema,
  }),
  z.object({
    type: z.literal('workspace-changes.file-read.request'),
    requestId: z.string().uuid(),
    input: workspaceChangeFileReadInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('workspace-changes.undo.request'),
    requestId: z.string().uuid(),
    input: workspaceChangesUndoInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.list.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointsListInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.preview-restore.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointRestorePreviewInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointRestoreInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore-and-fork.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointRestoreAndForkInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session-diff.read.request'),
    requestId: z.string().uuid(),
    input: sessionDiffReadInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-diff.file-read.request'),
    requestId: z.string().uuid(),
    input: sessionDiffFileReadInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('working-tree-diff.read.request'),
    requestId: z.string().uuid(),
    input: workingTreeDiffReadInputSchema,
  }),
  z.strictObject({
    type: z.literal('working-tree-diff.file-read.request'),
    requestId: z.string().uuid(),
    input: workingTreeDiffFileReadInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  ...codeReviewRequests,
  z.strictObject({
    type: z.literal('preferred-editor.get.request'),
    requestId: z.string().uuid(),
  }),
  z.strictObject({
    type: z.literal('preferred-editor.set.request'),
    requestId: z.string().uuid(),
    input: preferredEditorUpdateInputSchema,
  }),
  z.strictObject({
    type: z.literal('external-editor.resolve-root.request'),
    requestId: z.string().uuid(),
    input: externalEditorTargetRootInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-worktrees.list.request'),
    requestId: z.string().uuid(),
    input: projectWorktreeListInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-worktree.inspect-main.request'),
    requestId: z.string().uuid(),
    input: sessionWorktreeInspectMainInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-worktree.inspect-exit.request'),
    requestId: z.string().uuid(),
    input: sessionWorktreeInspectExitInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-worktree.bind.request'),
    requestId: z.string().uuid(),
    input: sessionWorktreeBindInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session-worktree.recreate.request'),
    requestId: z.string().uuid(),
    input: sessionWorktreeRecreateInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.inspect.request'),
    requestId: z.string().uuid(),
    input: worktreeDeliveryInspectInputSchema,
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.commit.request'),
    requestId: z.string().uuid(),
    input: worktreeCommitInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.squash-merge.request'),
    requestId: z.string().uuid(),
    input: worktreeSquashMergeInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.undo-merge.request'),
    requestId: z.string().uuid(),
    input: worktreeUndoMergeInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('side-chat.create.request'),
    requestId: z.string().uuid(),
    input: createSideChatInputSchema,
  }),
  z.strictObject({
    type: z.literal('side-chat.create-receipt.request'),
    requestId: z.string().uuid(),
    input: readSideChatReceiptInputSchema,
  }),
  z.strictObject({
    type: z.literal('side-chat.list.request'),
    requestId: z.string().uuid(),
    input: listSideChatsInputSchema,
  }),
  z.strictObject({
    type: z.literal('side-chat.discard-empty.request'),
    requestId: z.string().uuid(),
    input: discardEmptySideChatInputSchema,
  }),
  z.strictObject({
    type: z.literal('side-chat.sync-main.request'),
    remoteRestricted: z.boolean().optional(),
    requestId: z.string().uuid(),
    input: sideChatSyncMainInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('side-chat.sync-main-receipt.request'),
    requestId: z.string().uuid(),
    input: readSideChatReceiptInputSchema,
  }),
  z.strictObject({
    type: z.literal('terminal.list.request'),
    requestId: z.string().uuid(),
    input: terminalListInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('terminal.create.request'),
    requestId: z.string().uuid(),
    input: terminalCreateInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('terminal.visibility.request'),
    requestId: z.string().uuid(),
    input: terminalVisibilityInputSchema,
  }),
  z.strictObject({
    type: z.literal('terminal.write.request'),
    requestId: z.string().uuid(),
    input: terminalWriteInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('terminal.resize.request'),
    requestId: z.string().uuid(),
    input: terminalResizeInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('terminal.close.request'),
    requestId: z.string().uuid(),
    input: terminalCloseInputSchema,
  }),
  z.strictObject({
    type: z.literal('terminal.snapshot.request'),
    requestId: z.string().uuid(),
    input: terminalSnapshotInputSchema,
  }),
  z.strictObject({
    type: z.literal('terminal.remote-view.request'),
    requestId: z.string().uuid(),
    input: terminalRemoteViewInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('terminal.claim-control.request'),
    requestId: z.string().uuid(),
    input: terminalClaimControlInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('terminal.release-remote-control.request'),
    requestId: z.string().uuid(),
    input: terminalReleaseRemoteControlInputSchema,
  }),
  z.strictObject({
    type: z.literal('workspace-search.query.request'),
    requestId: z.string().uuid(),
    input: workspaceSearchInputSchema,
    remoteRestricted: z.literal(true).optional(),
  }),
  z.strictObject({
    type: z.literal('workspace-search.resolve.request'),
    requestId: z.string().uuid(),
    input: workspaceSearchResolveInputSchema,
  }),
  z.strictObject({
    type: z.literal('workspace-search.files.request'),
    requestId: z.string().uuid(),
    input: workspaceFileSearchInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('workspace-search.conversations.request'),
    requestId: z.string().uuid(),
    input: conversationMentionSearchInputSchema,
  }),
  z.strictObject({
    type: z.literal('workspace-search.conversation-preview.request'),
    requestId: z.string().uuid(),
    input: conversationMentionPreviewInputSchema,
  }),
  z.strictObject({
    type: z.literal('conversation.usage.get.request'),
    requestId: z.string().uuid(),
    input: sessionUsageGetInputSchema,
  }),
  z.strictObject({
    type: z.literal('conversation.breaker.respond.request'),
    requestId: z.string().uuid(),
    input: loopBreakerActionInputSchema,
  }),
  z.strictObject({
    type: z.literal('terminal.tail.request'),
    requestId: z.string().uuid(),
    input: terminalTailReadInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-scripts.list.request'),
    requestId: z.string().uuid(),
    input: projectScriptsListInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-scripts.save.request'),
    requestId: z.string().uuid(),
    input: projectScriptSaveInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-scripts.delete.request'),
    requestId: z.string().uuid(),
    input: projectScriptDeleteInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-scripts.reorder.request'),
    requestId: z.string().uuid(),
    input: projectScriptReorderInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-scripts.preview-package-json.request'),
    requestId: z.string().uuid(),
    input: projectScriptPackageJsonPreviewInputSchema,
  }),
  z.strictObject({
    type: z.literal('project-scripts.run.request'),
    requestId: z.string().uuid(),
    input: projectScriptRunInputSchema,
    ownerKey: z.string().uuid().optional(),
  }),
  z.strictObject({
    type: z.literal('local-telemetry.session-state.request'),
    requestId: z.string().uuid(),
    input: localTelemetrySessionStateInputSchema,
  }),
])

export type UtilityRequest = z.infer<typeof utilityRequestSchema>

export const utilityResponseSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('updates.state.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(updateStoredStateSchema),
  }),
  z.strictObject({
    type: z.literal('updates.notice.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(updateNoticeResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-archive.prepare.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceArchivePreviewSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-archive.receipt.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceArchiveReceiptSchema),
  }),
  z.strictObject({
    type: z.literal('session.delete.prepare.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionDeletePreviewSchema),
  }),
  z.strictObject({
    type: z.literal('session.delete.confirm.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionDeleteReceiptSchema),
  }),
  skillResponse('universal-skills.list.response', listUniversalSkillsResultSchema),
  skillResponse('universal-skill-preview.read.response', universalSkillDocumentSchema),
  skillResponse('universal-skill.set-enabled.response', universalSkillSchema),
  skillResponse('universal-skill.approve.response', universalSkillSchema),
  skillResponse('universal-skill-proposal.read.response', skillChangeProposalDetailSchema),
  skillResponse(
    'universal-skill-proposal.resolve.response',
    resolveSkillChangeProposalResultSchema,
  ),
  skillResponse('universal-skill.delete.response', deleteUniversalSkillResultSchema),
  skillResponse('universal-skill.create-blank.response', universalSkillSchema),
  skillResponse('universal-skill-import.inspect-remote.response', universalSkillImportReviewSchema),
  skillResponse('universal-skill-import.inspect-local.response', universalSkillImportReviewSchema),
  skillResponse('universal-skill-import.read-file.response', readSkillImportReviewFileResultSchema),
  skillResponse('universal-skill-import.install.response', universalSkillSchema),
  skillResponse('universal-skill-import.discard.response', discardSkillImportReviewResultSchema),
  z.object({
    type: z.literal('skill-document.read.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(skillDocumentSchema),
  }),
  z.object({
    type: z.literal('skill-document.cancel.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(z.object({ ready: z.literal(true) })),
  }),
  z.object({
    type: z.literal('project-preview.cancel.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(z.object({ ready: z.literal(true) })),
  }),
  z.object({
    type: z.literal('session.fork.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionForkResultSchema),
  }),
  z.object({
    type: z.literal('native-input.read.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(nativeInteractionDetailsSchema),
  }),
  z.object({
    type: z.literal('conversation.interests.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(z.object({ ready: z.literal(true) })),
  }),
  z.object({
    type: z.literal('runtime.shutdown.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(
      z.object({
        flushed: z.literal(true),
        unconfirmedTerminals: z.number().int().nonnegative().max(MAX_TOTAL_TERMINALS).optional(),
      }),
    ),
  }),
  z.object({
    type: z.literal('native-presence.read.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(nativePresenceSnapshotSchema),
  }),
  z.object({
    type: z.literal('native-attention.read.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(nativeAttentionPageSchema),
  }),
  z.object({
    type: z.literal('native-session.resolve.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCatalogChangeSchema),
  }),
  z.object({
    type: z.literal('native-session.opened.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(nativeSessionOpenedResultSchema),
  }),
  z.object({
    type: z.literal('native-jump-list.suppression.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(nativeJumpListSuppressionResultSchema),
  }),
  z.object({
    type: z.literal('native-quit.prepare.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(nativeQuitPreparationSchema),
  }),
  z.object({
    type: z.literal('native-quit.cancel.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(nativeQuitCancelledResultSchema),
  }),
  z.object({
    type: z.literal('runtime.health.response'),
    requestId: z.string().uuid(),
    health: runtimeHealthSchema,
  }),
  z.object({
    type: z.literal('comment-source.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(commentSourceResolutionSchema),
  }),
  z.object({
    type: z.literal('appearance.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(appearanceSettingsSchema),
  }),
  z.strictObject({
    type: z.literal('locale.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(localeSettingsSchema),
  }),
  z.object({
    type: z.literal('runtime-preparation.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(runtimePreparationSchema),
  }),
  z.object({
    type: z.literal('default-session-settings.get.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(defaultSessionSettingsEditorStateSchema),
  }),
  z.object({
    type: z.literal('default-session-settings.save.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(defaultSessionSettingsStateSchema),
  }),
  z.strictObject({
    type: z.literal('project-session-defaults.get.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectSessionDefaultsEditorStateSchema),
  }),
  z.strictObject({
    type: z.literal('project-session-defaults.state.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectSessionDefaultsStateSchema),
  }),
  z.strictObject({
    type: z.literal('provider-usage.snapshot.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(providerUsageSnapshotSchema),
  }),
  z.strictObject({
    type: z.literal('provider-usage.cancel.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(providerUsageCancelResultSchema),
  }),
  z.strictObject({
    type: z.literal('provider-usage.release-owner.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(providerUsageReadyResultSchema),
  }),
  z.object({
    type: z.literal('project-catalog.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectCatalogStateSchema),
  }),
  z.object({
    type: z.literal('project-context.read.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectContextSchema),
  }),
  z.object({
    type: z.literal('project-catalog.rename.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectNameChangeSchema),
  }),
  z.object({
    type: z.literal('session-catalog.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCatalogReplySchema),
  }),
  z.object({
    type: z.literal('session-page.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionPageSchema),
  }),
  z.object({
    type: z.literal('session-groups.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionGroupPageSchema),
  }),
  z.object({
    type: z.literal('session-group.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionGroupDetailSchema),
  }),
  z.object({
    type: z.literal('session-membership.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionMembershipSchema),
  }),
  z.object({
    type: z.literal('session-navigation.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(locatedSessionNavigationSchema),
  }),
  z.object({
    type: z.literal('session-creation-state.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCreationStateSchema),
  }),
  z.object({
    type: z.literal('session-group-change.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionGroupMutationSchema),
  }),
  z.object({
    type: z.literal('session-creation.prepare.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(defaultSessionSettingsEditorStateSchema),
  }),
  z.object({
    type: z.literal('session-settings.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionSettingsEditorStateSchema),
  }),
  z.object({
    type: z.literal('session-settings.save.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionSettingsSaveResultSchema),
  }),
  z.object({
    type: z.literal('skills.page.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(skillCatalogPageSchema),
  }),
  z.object({
    type: z.literal('conversation.image.write.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(imageWriteStateSchema),
  }),
  z.object({
    type: z.literal('conversation.image.choose.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(conversationImagesSchema),
  }),
  z.object({
    type: z.literal('conversation.image.read.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(imageReadPartSchema),
  }),
  z.object({
    type: z.literal('conversation.input.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(conversationInputStateSchema),
  }),
  z.object({
    type: z.literal('conversation.input.release-owner.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(z.object({ ready: z.literal(true) })),
  }),
  z.object({
    type: z.literal('conversation.page.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(conversationPageSchema),
  }),
  z.object({
    type: z.literal('conversation.patch.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(conversationPatchSchema),
  }),
  z.object({
    type: z.literal('project-file.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectFileSchema),
  }),
  z.object({
    type: z.literal('project-image.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(utilityProjectImageSchema),
  }),
  z.object({
    type: z.literal('workspace-changes.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceChangesPageSchema),
  }),
  z.object({
    type: z.literal('workspace-changes.file-response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceChangeFilePreviewSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointsListSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.preview-restore.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointRestorePreviewSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointRestoreResultSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore-and-fork.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointRestoreAndForkResultSchema),
  }),
  z.strictObject({
    type: z.literal('session-diff.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionDiffPageSchema),
  }),
  z.strictObject({
    type: z.literal('working-tree-diff.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workingTreeDiffPageSchema),
  }),
  ...codeReviewResponses,
  z.strictObject({
    type: z.literal('preferred-editor.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(persistableExternalEditorIdSchema.nullable()),
  }),
  z.strictObject({
    type: z.literal('external-editor.resolve-root.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(externalEditorTargetRootResultSchema),
  }),
  z.strictObject({
    type: z.literal('project-worktrees.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectWorktreeOverviewSchema),
  }),
  z.strictObject({
    type: z.literal('session-worktree.inspect-main.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionWorktreeMainInspectionSchema),
  }),
  z.strictObject({
    type: z.literal('session-worktree.inspect-exit.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionWorktreeExitInspectionSchema),
  }),
  z.strictObject({
    type: z.literal('session-worktree.bind.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionWorktreeMutationResultSchema),
  }),
  z.strictObject({
    type: z.literal('session-worktree.recreate.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionWorktreeMutationResultSchema),
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.inspect.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(worktreeDeliveryStatusSchema),
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.commit.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(worktreeCommitResultSchema),
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.squash-merge.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(worktreeSquashMergeResultSchema),
  }),
  z.strictObject({
    type: z.literal('worktree-delivery.undo-merge.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(worktreeUndoMergeResultSchema),
  }),
  z.strictObject({
    type: z.literal('side-chat.create.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(createSideChatReceiptSchema),
  }),
  z.strictObject({
    type: z.literal('side-chat.create-receipt.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(createSideChatReceiptSchema.nullable()),
  }),
  z.strictObject({
    type: z.literal('side-chat.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(listSideChatsPageSchema),
  }),
  z.strictObject({
    type: z.literal('side-chat.discard-empty.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(discardEmptySideChatResultSchema),
  }),
  z.strictObject({
    type: z.literal('side-chat.sync-main.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sideChatSyncMainReceiptSchema),
  }),
  z.strictObject({
    type: z.literal('side-chat.sync-main-receipt.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sideChatSyncMainReceiptSchema.nullable()),
  }),
  z.strictObject({
    type: z.literal('terminal.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalListResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.create.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalSummarySchema),
  }),
  z.strictObject({
    type: z.literal('terminal.visibility.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalVisibilityResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.write.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalWriteResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.resize.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalResizeResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.close.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalCloseResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.snapshot.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalSnapshotResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.remote-view.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalRemoteViewResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.claim-control.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalClaimControlResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.release-remote-control.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalReleaseRemoteControlResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-search.query.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceSearchResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-search.resolve.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceSearchResolutionSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-search.files.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceFileSearchResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-search.conversations.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(conversationMentionSearchResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-search.conversation-preview.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(conversationMentionPreviewResultSchema),
  }),
  z.strictObject({
    type: z.literal('conversation.usage.get.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionUsageSnapshotSchema),
  }),
  z.strictObject({
    type: z.literal('conversation.breaker.respond.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(loopBreakerActionResultSchema),
  }),
  z.strictObject({
    type: z.literal('terminal.tail.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(terminalTailReadResultSchema),
  }),
  z.strictObject({
    type: z.literal('project-scripts.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectScriptsListResultSchema),
  }),
  z.strictObject({
    type: z.literal('project-scripts.save.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectScriptSchema),
  }),
  z.strictObject({
    type: z.literal('project-scripts.delete.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectScriptDeleteResultSchema),
  }),
  z.strictObject({
    type: z.literal('project-scripts.reorder.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectScriptsListResultSchema),
  }),
  z.strictObject({
    type: z.literal('project-scripts.preview-package-json.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectScriptPackageJsonPreviewResultSchema),
  }),
  z.strictObject({
    type: z.literal('project-scripts.run.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectScriptRunResultSchema),
  }),
  z.strictObject({
    type: z.literal('local-telemetry.session-state.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(localTelemetrySessionStateSchema),
  }),
])

export type UtilityResponse = z.infer<typeof utilityResponseSchema>

export const runtimeStartupFailureSchema = z.strictObject({
  type: z.literal('runtime.startup-failed.event'),
  failureId: z.string().uuid(),
  stage: z.enum(['persistence', 'runtime']),
  code: z.enum([
    'DATABASE_IN_USE',
    'DATABASE_INCOMPATIBLE',
    'DATABASE_BACKUP_FAILED',
    'DATABASE_MIGRATION_FAILED',
    'DATABASE_STORAGE_FAILED',
  ]),
  reason: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z-]+$/u),
  dataFilePath: z.string().min(1).max(4096),
  backupFilePath: z.string().min(1).max(4096).optional(),
  partialBackupFilePath: z.string().min(1).max(4096).optional(),
  stagingFilePath: z.string().min(1).max(4096).optional(),
})
export type RuntimeStartupFailure = z.infer<typeof runtimeStartupFailureSchema>
export const runtimeStartupFailureAckSchema = z.strictObject({
  type: z.literal('runtime.startup-failed.ack'),
  failureId: z.string().uuid(),
})

export const sessionCatalogPushEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('session-change'),
    change: sessionCatalogChangeSchema,
    created: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('group-mutation'),
    projectId: z.string().uuid(),
    mutation: sessionGroupMutationSchema,
  }),
  z.strictObject({
    kind: z.literal('session-deleted'),
    sessionId: z.string().uuid(),
    projectId: z.string().uuid(),
    groupId: z.string().uuid().nullable().optional(),
    dissolvedGroupId: z.string().uuid().nullable().optional(),
    groupRevision: z.number().int().nonnegative().optional(),
    revision: z.number().int().nonnegative(),
  }),
])
export type SessionCatalogPushEvent = z.infer<typeof sessionCatalogPushEventSchema>

export const utilityEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('runtime.ready.event') }),
  z.strictObject({
    type: z.literal('native-presence.quit-recent.event'),
    version: nativePresenceVersionSchema,
    sessions: z.array(nativeSessionRowSchema).max(NATIVE_MENU_ITEMS),
  }),
  z.strictObject({
    type: z.literal('native-presence.changed.event'),
    version: nativePresenceVersionSchema,
  }),
  runtimeStartupFailureSchema,
  z.strictObject({
    type: z.literal('conversation.patch.event'),
    patch: conversationPatchSchema,
    progress: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('session.notification.event'),
    event: sessionNotificationEventSchema,
  }),
  z.strictObject({
    type: z.literal('runtime-preparation.invalidated.event'),
    event: runtimePreparationInvalidatedEventSchema,
  }),
  z.strictObject({
    type: z.literal('session-catalog.push.event'),
    event: sessionCatalogPushEventSchema,
  }),
  z.strictObject({
    type: z.literal('terminal.output.event'),
    event: terminalOutputEventSchema,
  }),
  z.strictObject({
    type: z.literal('terminal.state.event'),
    event: terminalStateEventSchema,
  }),
])
export type UtilityEvent = z.infer<typeof utilityEventSchema>

export interface DesktopBridge extends CodeReviewBridge {
  getUpdateState(): Promise<RpcResult<UpdateState>>
  checkForUpdates(): Promise<RpcResult<UpdateState>>
  setUpdatePreferences(input: UpdatePreferencesInput): Promise<RpcResult<UpdateState>>
  claimUpdateNotice(input: { version: string }): Promise<RpcResult<{ claimed: boolean }>>
  onUpdateStateChanged(listener: (state: UpdateState) => void): () => void
  resolveNativeSession(input: NativeSessionResolveInput): Promise<RpcResult<SessionCatalogChange>>
  recordNativeSessionOpened(input: NativeSessionOpenInput): Promise<RpcResult<{ recorded: true }>>
  readNativeAttention(input: NativeAttentionReadInput): Promise<RpcResult<NativeAttentionPage>>
  onNativePresenceChanged(listener: (version: NativePresenceVersion) => void): () => void
  onSessionReminderChanged(listener: (state: SessionReminderState) => void): () => void
  viewSessionReminder(input: SessionReminderAction): Promise<RpcResult<SessionReminderActionResult>>
  dismissSessionReminder(
    input: SessionReminderAction,
  ): Promise<RpcResult<SessionReminderActionResult>>
  getNativeNavigation(): Promise<RpcResult<NativeNavigationIntent | null>>
  acknowledgeNativeNavigation(
    input: NativeNavigationAckInput,
  ): Promise<RpcResult<{ acknowledged: true }>>
  onNativeNavigationChanged(listener: (intent: NativeNavigationIntent) => void): () => void
  getNativeQuitState(): Promise<RpcResult<NativeQuitState | null>>
  onNativeQuitStateChanged(listener: (state: NativeQuitState | null) => void): () => void
  respondNativeQuit(input: NativeQuitDecisionInput): Promise<RpcResult<{ accepted: true }>>
  prepareWorkspaceArchive(
    input: WorkspaceArchivePrepareInput,
  ): Promise<RpcResult<WorkspaceArchivePreview>>
  readWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>>
  cancelWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>>
  /** Fixture-only scalar observation; local Preload counters, never generic IPC or business DTOs. */
  observeMonacoWorkerTraffic?(this: void, observation: MonacoIpcObservation): void
  getDiagnosticStatus?(): Promise<DiagnosticStatus>
  onDiagnosticStatusChanged?(listener: (status: DiagnosticStatus) => void): () => void
  reportRendererFault?(fault: RendererFault): void
  reportTranscriptScrollDiagnostic?(input: TranscriptScrollDiagnosticInput): void
  forkSession(input: SessionForkInput): Promise<RpcResult<SessionForkResult>>
  saveSessionPermission(input: SessionPermissionSaveInput): Promise<RpcResult<SessionCatalogChange>>
  saveSessionSpeed(input: SessionSpeedSaveInput): Promise<RpcResult<SessionCatalogChange>>
  saveSessionLeadModel(input: SessionLeadModelSaveInput): Promise<RpcResult<SessionCatalogChange>>
  readNativeInput(input: NativeInputRead): Promise<RpcResult<NativeInteractionDetails>>
  respondNativeInput(input: NativeInputRespond): Promise<RpcResult<ConversationPatch>>
  openNativeInputURL(input: NativeInputRead): Promise<RpcResult<{ opened: true }>>
  respondNativePermission(
    input: NativePermissionRespondInput,
  ): Promise<RpcResult<ConversationPatch>>
  getAppInfo(): Promise<RpcResult<AppInfo>>
  getRuntimeHealth(): Promise<RpcResult<RuntimeHealth>>
  getRuntimePreparation(input?: RuntimePreparationGetInput): Promise<RpcResult<RuntimePreparation>>
  onRuntimePreparationInvalidated?(
    listener: (event: RuntimePreparationInvalidatedEvent) => void,
  ): () => void
  chooseRuntimeExecutable(agentId: RuntimeAgentId): Promise<RpcResult<RuntimePreparation>>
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
  refreshProviderUsage(input: ProviderUsageRefreshInput): Promise<RpcResult<ProviderUsageSnapshot>>
  cancelProviderUsage(
    input: ProviderUsageCancelInput,
  ): Promise<RpcResult<ProviderUsageCancelResult>>
  getProjectCatalog(): Promise<RpcResult<ProjectCatalogState>>
  readProjectContext(input: ProjectContextInput): Promise<RpcResult<ProjectContext>>
  openProjectDirectory(input: ProjectContextInput): Promise<RpcResult<{ opened: true }>>
  chooseAndAddProject(): Promise<RpcResult<ProjectCatalogState>>
  archiveProject(
    projectId: string,
    operationId?: string,
    targetHostKey?: string,
  ): Promise<RpcResult<ProjectCatalogState>>
  restoreProject(projectId: string, targetHostKey?: string): Promise<RpcResult<ProjectCatalogState>>
  renameProject(input: ProjectNameChange): Promise<RpcResult<ProjectNameChange>>
  getSessionCatalog(
    projectId: string,
    cursor?: SessionCatalogCursor,
  ): Promise<RpcResult<SessionCatalogPage>>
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
    projectId: string,
    requestedAgents?: RequestedAgentsInput,
    targetHostKey?: string,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>>
  createSession(input: SessionCreateInput): Promise<RpcResult<SessionCatalogChange>>
  renameSession(input: SessionRenameInput): Promise<RpcResult<SessionCatalogChange>>
  markSessionRead(input: SessionMarkReadInput): Promise<RpcResult<SessionCatalogChange>>
  archiveSession(
    sessionId: string,
    operationId?: string,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
    targetHostKey?: string,
  ): Promise<RpcResult<SessionCatalogChange>>
  restoreSession(
    sessionId: string,
    targetHostKey?: string,
    searchCheckout?: SessionRestoreInput['searchCheckout'],
  ): Promise<RpcResult<SessionCatalogChange>>
  prepareDeleteSession?(input: SessionDeletePrepareInput): Promise<RpcResult<SessionDeletePreview>>
  confirmDeleteSession?(input: SessionDeleteConfirmInput): Promise<RpcResult<SessionDeleteReceipt>>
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
  setSessionSidebarHidden(
    input: SessionSidebarHiddenInput,
  ): Promise<RpcResult<SessionCatalogChange>>
  setSessionPinned?(input: SessionPinInput): Promise<RpcResult<SessionCatalogChange>>
  onSessionCatalogChanged?(listener: (event: SessionCatalogPushEvent) => void): () => void
  getProjectSessionDefaultsEditorState?(
    input: ProjectSessionDefaultsGetInput,
  ): Promise<RpcResult<ProjectSessionDefaultsEditorState>>
  saveProjectSessionDefaults?(
    input: ProjectSessionDefaultsSaveInput,
  ): Promise<RpcResult<ProjectSessionDefaultsState>>
  resetProjectSessionDefaults?(
    input: ProjectSessionDefaultsResetInput,
  ): Promise<RpcResult<ProjectSessionDefaultsState>>
  getSessionSettings(
    sessionId: string,
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<SessionSettingsEditorState>>
  saveSessionSettings(
    input: SessionSettingsSaveInput,
  ): Promise<RpcResult<SessionSettingsSaveResult>>
  cancelSkillCatalog(sessionId: string): Promise<RpcResult<{ ready: true }>>
  setComposerEditingState(
    input: import('./skills.js').ComposerEditingState,
  ): Promise<RpcResult<{ ready: true }>>
  onComposerEditCommand(
    listener: (command: import('./skills.js').ComposerEditCommand) => void,
  ): () => void
  settleComposerEdit(
    input: import('./skills.js').ComposerEditReceipt,
  ): Promise<RpcResult<{ ready: true }>>
  listUniversalSkills(
    input: import('./skills.js').ListUniversalSkillsInput,
  ): Promise<RpcResult<import('./skills.js').ListUniversalSkillsResult>>
  readUniversalSkillPreview(
    input: import('./skills.js').ReadUniversalSkillPreviewInput,
  ): Promise<RpcResult<import('./skills.js').UniversalSkillDocument>>
  setUniversalSkillEnabled(
    input: import('./skills.js').SetUniversalSkillEnabledInput,
  ): Promise<RpcResult<import('./skills.js').UniversalSkill>>
  approveUniversalSkill(
    input: import('./skills.js').ApproveUniversalSkillInput,
  ): Promise<RpcResult<import('./skills.js').UniversalSkill>>
  readSkillChangeProposal(
    input: import('./skills.js').ReadSkillChangeProposalInput,
  ): Promise<RpcResult<import('./skills.js').SkillChangeProposalDetail>>
  resolveSkillChangeProposal(
    input: import('./skills.js').ResolveSkillChangeProposalInput,
  ): Promise<RpcResult<import('./skills.js').ResolveSkillChangeProposalResult>>
  deleteUniversalSkill(
    input: import('./skills.js').DeleteUniversalSkillInput,
  ): Promise<RpcResult<import('./skills.js').DeleteUniversalSkillResult>>
  createBlankUniversalSkill(
    input: import('./skills.js').CreateBlankUniversalSkillInput,
  ): Promise<RpcResult<import('./skills.js').UniversalSkill>>
  inspectRemoteSkillUrl(
    input: import('./skills.js').InspectRemoteSkillUrlInput,
  ): Promise<RpcResult<import('./skills.js').UniversalSkillImportReview>>
  pickAndInspectLocalSkillDirectory(
    input: import('./skills.js').PickAndInspectLocalSkillDirectoryInput,
  ): Promise<RpcResult<import('./skills.js').PickAndInspectLocalSkillDirectoryResult>>
  readSkillImportReviewFile(
    input: import('./skills.js').ReadSkillImportReviewFileInput,
  ): Promise<RpcResult<import('./skills.js').ReadSkillImportReviewFileResult>>
  installReviewedSkill(
    input: import('./skills.js').InstallReviewedSkillInput,
  ): Promise<RpcResult<import('./skills.js').UniversalSkill>>
  discardSkillImportReview(
    input: import('./skills.js').DiscardSkillImportReviewInput,
  ): Promise<RpcResult<import('./skills.js').DiscardSkillImportReviewResult>>
  openGlobalSkillsFolder(): Promise<RpcResult<import('./skills.js').OpenGlobalSkillsFolderResult>>
  readSkillDocument(
    input: import('./skills.js').SkillDocumentRead,
  ): Promise<RpcResult<import('./skills.js').SkillDocument>>
  cancelSkillDocument(requestId: string): Promise<RpcResult<{ ready: true }>>
  readSkillCatalog(
    input: import('./skills.js').SkillCatalogRead,
  ): Promise<RpcResult<import('./skills.js').SkillCatalogPage>>
  actOnCollaboration(
    input: import('./collaboration.js').CollaborationActionInput,
  ): Promise<RpcResult<ConversationPatch>>
  respondRoleDelegation(input: RoleDelegationRespondInput): Promise<RpcResult<ConversationPatch>>
  revokeDelegationPolicy(input: RevokeDelegationPolicyInput): Promise<RpcResult<ConversationPatch>>
  resolveLeadHandoffProposal(
    input: ResolveLeadHandoffProposalInput,
  ): Promise<RpcResult<ConversationPatch>>
  getConversation(input: ConversationGetInput): Promise<RpcResult<ConversationPage>>
  setConversationInterest(
    sessionId: string | readonly string[] | null,
    generation: number,
  ): Promise<RpcResult<{ ready: true }>>
  createSideChat(input: CreateSideChatInput): Promise<RpcResult<CreateSideChatReceipt>>
  readCreateSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<CreateSideChatReceipt | null>>
  listSideChats(input: ListSideChatsInput): Promise<RpcResult<ListSideChatsPage>>
  discardEmptySideChat(
    input: DiscardEmptySideChatInput,
  ): Promise<RpcResult<DiscardEmptySideChatResult>>
  syncSideChatToMain(input: SideChatSyncMainInput): Promise<RpcResult<SideChatSyncMainReceipt>>
  readSyncSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<SideChatSyncMainReceipt | null>>
  writeConversationImage(
    input: import('./images.js').ImageWriteInput,
  ): Promise<RpcResult<import('./images.js').ImageWriteState>>
  chooseConversationImages(
    input: import('./images.js').ImageChooseInput,
  ): Promise<RpcResult<import('./images.js').ConversationImage[]>>
  readConversationImage(
    input: import('./images.js').ImageReadInput,
  ): Promise<RpcResult<import('./images.js').ImageReadPart>>
  writeConversationInput(input: ConversationInputWrite): Promise<RpcResult<ConversationInputState>>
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
  sendConversationMessage(input: ConversationSendInput): Promise<RpcResult<ConversationPatch>>
  saveCommentDraft(input: CommentDraftSaveInput): Promise<RpcResult<ConversationPatch>>
  removeCommentDraft(input: CommentDraftRemoveInput): Promise<RpcResult<ConversationPatch>>
  resolveCommentSource(
    sessionId: string,
    commentId: string,
  ): Promise<RpcResult<CommentSourceResolution>>
  stopConversation(input: ConversationStopInput): Promise<RpcResult<ConversationPatch>>
  recoverOccupiedNativeContext?(
    input: RecoverOccupiedContextInput,
  ): Promise<RpcResult<ConversationPatch>>
  resolveReturnedInput(
    input: ConversationReturnedInputActionInput,
  ): Promise<RpcResult<ConversationPatch>>
  onConversationChanged(listener: (patch: ConversationPatch) => void): () => void
  readProjectFile(input: ProjectFileReadInput): Promise<RpcResult<ProjectFile>>
  readProjectImage?(input: ProjectImageReadInput): Promise<RpcResult<ProjectImage>>
  cancelProjectPreviewRead?(requestId: string): Promise<RpcResult<{ ready: true }>>
  revealLocalFile?(input: LocalFileRevealInput): Promise<RpcResult<LocalFileRevealResult>>
  openLocalHtmlInBrowser?(
    input: LocalHtmlBrowserOpenInput,
  ): Promise<RpcResult<LocalHtmlBrowserOpenResult>>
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
  readWorkingTreeDiff?(input: WorkingTreeDiffReadInput): Promise<RpcResult<WorkingTreeDiffPage>>
  readWorkingTreeDiffFile?(
    input: WorkingTreeDiffFileReadInput,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  listInstalledEditors?(
    input?: ExternalEditorListInput,
  ): Promise<RpcResult<ExternalEditorListResult>>
  openInEditor?(input: ExternalEditorOpenInput): Promise<RpcResult<ExternalEditorOpenResult>>
  getAppearanceSettings(): Promise<RpcResult<AppearanceSnapshot>>
  updateAppearanceSettings(input: AppearanceSettingsUpdate): Promise<RpcResult<AppearanceSnapshot>>
  resetAppearanceSettings(input: AppearanceSettingsReset): Promise<RpcResult<AppearanceSnapshot>>
  onAppearanceSettingsChanged(listener: (snapshot: AppearanceSnapshot) => void): () => void
  getLocaleSettings(): Promise<RpcResult<LocaleSnapshot>>
  updateLocaleSettings(input: LocaleUpdateInput): Promise<RpcResult<LocaleSnapshot>>
  onLocaleChanged(listener: (snapshot: LocaleSnapshot) => void): () => void
  listTerminals(input: TerminalListInput): Promise<RpcResult<TerminalListResult>>
  createTerminal(input: TerminalCreateInput): Promise<RpcResult<TerminalSummary>>
  subscribeTerminal(input: TerminalSubscribeInput): Promise<RpcResult<TerminalSubscribeResult>>
  unsubscribeTerminal(
    input: TerminalUnsubscribeInput,
  ): Promise<RpcResult<TerminalUnsubscribeResult>>
  ackTerminalOutput(input: TerminalAckOutputInput): Promise<RpcResult<TerminalAckOutputResult>>
  releaseProjectTerminalViews(
    input: TerminalReleaseProjectViewsInput,
  ): Promise<RpcResult<TerminalReleaseProjectViewsResult>>
  writeTerminal(input: TerminalWriteInput): Promise<RpcResult<TerminalWriteResult>>
  resizeTerminal(input: TerminalResizeInput): Promise<RpcResult<TerminalResizeResult>>
  closeTerminal(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>>
  readTerminalSnapshot(input: TerminalSnapshotInput): Promise<RpcResult<TerminalSnapshotResult>>
  readRemoteTerminalView?(
    input: TerminalRemoteViewInput,
  ): Promise<RpcResult<TerminalRemoteViewResult>>
  getRemoteTerminalCapabilities?(): Promise<RpcResult<RemoteTerminalCapabilities>>
  claimTerminalControl?(
    input: TerminalClaimControlInput,
  ): Promise<RpcResult<TerminalClaimControlResult>>
  consumeTerminalLastExitNotice(): Promise<RpcResult<TerminalLastExitNotice | null>>
  onTerminalOutput(listener: (event: TerminalOutputEvent) => void): () => void
  onTerminalState(listener: (event: TerminalStateEvent) => void): () => void
  resolveWorkspaceSearchHit?(
    input: WorkspaceSearchResolveInput,
  ): Promise<RpcResult<WorkspaceSearchResolution>>
  searchWorkspace(input: WorkspaceSearchInput): Promise<RpcResult<WorkspaceSearchResult>>
  searchWorkspaceFiles?(
    input: WorkspaceFileSearchInput,
  ): Promise<RpcResult<WorkspaceFileSearchResult>>
  searchConversationMentions?(
    input: ConversationMentionSearchInput,
  ): Promise<RpcResult<ConversationMentionSearchResult>>
  readConversationMentionPreview?(
    input: ConversationMentionPreviewInput,
  ): Promise<RpcResult<ConversationMentionPreviewResult>>
  getSessionUsage?(input: SessionUsageGetInput): Promise<RpcResult<SessionUsageSnapshot>>
  respondLoopBreaker?(input: LoopBreakerActionInput): Promise<RpcResult<LoopBreakerActionResult>>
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
  runProjectScript?(input: ProjectScriptRunInput): Promise<RpcResult<ProjectScriptRunResult>>
  getRemoteControlStatus?(): Promise<RpcResult<RemoteControlStatus>>
  onRemoteControlChanged?(listener: (status: RemoteControlStatus) => void): () => void
  onRemoteHostCatalogChanged?(listener: (event: RemoteHostCatalogEvent) => void): () => void
  saveRemoteRelaySettings?(input: RemoteRelaySettingsInput): Promise<RpcResult<RemoteControlStatus>>
  clearRemoteRelaySettings?(): Promise<RpcResult<RemoteControlStatus>>
  setRemoteHostEnabled?(
    input: RemoteControlHostEnabledInput,
  ): Promise<RpcResult<RemoteControlStatus>>
  setRemoteTerminalAccess?(
    input: RemoteControlTerminalAccessInput,
  ): Promise<RpcResult<RemoteControlStatus>>
  startRemotePairing?(): Promise<RpcResult<RemoteControlStatus>>
  cancelRemotePairing?(): Promise<RpcResult<RemoteControlStatus>>
  confirmRemotePairingSas?(
    input: RemoteControlSasConfirmInput,
  ): Promise<RpcResult<RemoteControlStatus>>
  disconnectRemoteClient?(
    input: RemoteControlDeviceIdInput,
  ): Promise<RpcResult<RemoteControlStatus>>
  revokeRemoteClient?(input: RemoteControlDeviceIdInput): Promise<RpcResult<RemoteControlStatus>>
  pairWithRemoteHost?(
    input: RemoteControlPairWithHostInput,
  ): Promise<RpcResult<RemoteControlStatus>>
  cancelRemoteClientPairing?(): Promise<RpcResult<RemoteControlStatus>>
  disconnectRemoteHost?(input: RemoteControlDeviceIdInput): Promise<RpcResult<RemoteControlStatus>>
  removeRemoteHost?(input: RemoteControlDeviceIdInput): Promise<RpcResult<RemoteControlStatus>>
  activateRemoteHost?(
    input: RemoteControlActivateHostInput,
  ): Promise<RpcResult<RemoteControlStatus>>
  setRemoteSidebarOrder?(
    input: RemoteControlSidebarOrderInput,
  ): Promise<RpcResult<RemoteControlStatus>>
  readRemoteHostCatalog?(
    input: RemoteControlDeviceIdInput,
  ): Promise<RpcResult<RemoteHostCatalogSnapshot>>
  localTelemetry?: {
    getStatus(): Promise<RpcResult<LocalTelemetryStatus>>
    getState?(): Promise<RpcResult<LocalTelemetryStateSnapshot>>
    onCapturePrompt(listener: (prompt: LocalTelemetryCapturePrompt) => void): () => void
    onAnalysisEvent(listener: (event: LocalTelemetryAnalysisEvent) => void): () => void
    prepareCapture?(
      input: LocalTelemetryPrepareCaptureInput,
    ): Promise<RpcResult<{ prepared: boolean }>>
    triggerCapture?(): Promise<RpcResult<{ triggered: boolean }>>
    openSnapshotsFolder?(): Promise<RpcResult<{ opened: boolean }>>
    saveSnapshot(input: LocalTelemetrySaveInput): Promise<RpcResult<LocalTelemetrySaveResult>>
    cancelCapture(input: LocalTelemetryCancelInput): Promise<RpcResult<{ cancelled: true }>>
    revealPath(input: LocalTelemetryRevealInput): Promise<RpcResult<{ revealed: true }>>
  }
  getClientEnvironment?(): ClientEnvironment
  releaseProjectImageLease?(leaseId: string): void
  onProjectImageLeaseRevoked?(listener: (leaseId: string) => void): () => void
  webSession?: WebSession
}
