import type {
  DesktopBridge,
  CodeIntelligenceBridge,
  CodeIntelligenceOwner,
  CodeIntelligenceChanged,
  CollaborationActionInput,
  CommentDraftRemoveInput,
  CommentDraftSaveInput,
  CommentSourceResolution,
  ConversationGetInput,
  ConversationImage,
  ConversationInputState,
  ConversationInputWrite,
  ConversationMentionPreviewInput,
  ConversationMentionPreviewResult,
  ConversationMentionSearchInput,
  ConversationMentionSearchResult,
  ConversationPage,
  ConversationPatch,
  ConversationQueueActionInput,
  ConversationQueueEnabledInput,
  ConversationQueueReturnInput,
  ConversationReturnedInputActionInput,
  ConversationSendInput,
  ConversationStopInput,
  CreateSessionGroupInput,
  CreateSideChatInput,
  CreateSideChatReceipt,
  DefaultSessionSettingsEditorState,
  DiscardEmptySideChatInput,
  DiscardEmptySideChatResult,
  DissolveSessionGroupInput,
  ImageReadInput,
  ImageReadPart,
  ImageWriteInput,
  ImageWriteState,
  ListSideChatsInput,
  ListSideChatsPage,
  LocateSessionNavigationInput,
  LocatedSessionNavigation,
  LoopBreakerActionInput,
  LoopBreakerActionResult,
  MoveSessionGroupInput,
  NativeInputRead,
  NativeInputRespond,
  NativeInteractionDetails,
  NativePermissionRespondInput,
  NativeSessionResolveInput,
  ProjectArchiveInput,
  ProjectCatalogState,
  ProjectContext,
  ProjectContextInput,
  ProjectFile,
  ProjectFileReadInput,
  ProjectImageReadInput,
  ProjectNameChange,
  ProjectScriptRunInput,
  ProjectScriptRunResult,
  ProjectScriptsListInput,
  ProjectScriptsListResult,
  ProjectSessionDefaultsEditorState,
  ProjectSessionDefaultsGetInput,
  ProjectSessionDefaultsResetInput,
  ProjectSessionDefaultsSaveInput,
  ProjectSessionDefaultsState,
  ProjectWorktreeListInput,
  ProjectWorktreeOverview,
  ProviderUsageCancelResult,
  ProviderUsageReadInput,
  ProviderUsageSnapshot,
  ProviderUsageUtilityCancelInput,
  ProviderUsageUtilityRefreshInput,
  ReadSideChatReceiptInput,
  RecoverOccupiedContextInput,
  RemoteTerminalCapabilities,
  RequestedAgentsInput,
  ResolveLeadHandoffProposalInput,
  RevokeDelegationPolicyInput,
  RoleDelegationRespondInput,
  RpcResult,
  RuntimePreparation,
  RuntimePreparationGetInput,
  RuntimePreparationInvalidatedEvent,
  SessionArchiveInput,
  SessionCatalogChange,
  SessionCatalogPage,
  SessionCatalogPageInput,
  SessionCatalogPushEvent,
  SessionCheckpointRestoreAndForkInput,
  SessionCheckpointRestoreAndForkResult,
  SessionCheckpointRestoreInput,
  SessionCheckpointRestorePreview,
  SessionCheckpointRestorePreviewInput,
  SessionCheckpointRestoreResult,
  SessionCheckpointsList,
  SessionCheckpointsListInput,
  SessionCreateInput,
  SessionCreationPrepareInput,
  SessionCreationState,
  SessionCreationStateInput,
  SessionDeleteConfirmInput,
  SessionDeletePrepareInput,
  SessionDeletePreview,
  SessionDeleteReceipt,
  SessionDiffFileReadInput,
  SessionDiffPage,
  SessionDiffReadInput,
  SessionForkInput,
  SessionForkResult,
  SessionGroupDetail,
  SessionGroupDetailInput,
  SessionGroupMutation,
  SessionGroupPage,
  SessionGroupPageInput,
  SessionLeadModelSaveInput,
  SessionMarkReadInput,
  SessionMembership,
  SessionMembershipInput,
  SessionPage,
  SessionPageInput,
  SessionPermissionSaveInput,
  SessionPinInput,
  SessionRenameInput,
  SessionRestoreInput,
  SessionSettingsEditorState,
  SessionSettingsInput,
  SessionSettingsSaveInput,
  SessionSettingsSaveResult,
  SessionSidebarHiddenInput,
  SessionSpeedSaveInput,
  SessionUsageGetInput,
  SessionUsageSnapshot,
  SessionWorktreeBindInput,
  SessionWorktreeMutationResult,
  SessionWorktreeRecreateInput,
  SetSessionGroupInput,
  SideChatSyncMainInput,
  SideChatSyncMainReceipt,
  SkillCatalogPage,
  SkillCatalogRead,
  SkillDocument,
  SkillDocumentRead,
  TerminalClaimControlInput,
  TerminalClaimControlResult,
  TerminalCloseInput,
  TerminalCloseResult,
  TerminalCreateInput,
  TerminalListInput,
  TerminalListResult,
  TerminalRemoteViewInput,
  TerminalRemoteViewResult,
  TerminalResizeInput,
  TerminalResizeResult,
  TerminalSummary,
  TerminalTailReadInput,
  TerminalTailReadResult,
  TerminalWriteInput,
  TerminalWriteResult,
  UpdateSessionGroupInput,
  UtilityProjectImage,
  WorkingTreeDiffFileReadInput,
  WorkingTreeDiffPage,
  WorkingTreeDiffReadInput,
  WorkspaceArchiveOperationInput,
  WorkspaceArchivePrepareInput,
  WorkspaceArchivePreview,
  WorkspaceArchiveReceipt,
  WorkspaceChangeFilePreview,
  WorkspaceChangeFileReadInput,
  WorkspaceChangesPage,
  WorkspaceChangesReadInput,
  WorkspaceChangesUndoInput,
  WorkspaceFileSearchInput,
  WorkspaceFileSearchResult,
  WorkspaceSearchInput,
  WorkspaceSearchResult,
  WorktreeCommitInput,
  WorktreeCommitResult,
  WorktreeDeliveryInspectInput,
  WorktreeDeliveryStatus,
  WorktreeSquashMergeInput,
  WorktreeSquashMergeResult,
  WorktreeUndoMergeInput,
  WorktreeUndoMergeResult,
} from '@pact/contracts'

type RoutedCodeMethods = {
  [
    K in Exclude<
      keyof CodeIntelligenceBridge,
      'onCodeIntelligenceChanged' | 'selectCodeIntelligenceExecutable'
    >
  ]?: (
    input: Parameters<CodeIntelligenceBridge[K]>[0],
    owner: CodeIntelligenceOwner,
  ) => ReturnType<CodeIntelligenceBridge[K]>
}
export interface WorkspaceRpcClient
  extends
    RoutedCodeMethods,
    Pick<
      DesktopBridge,
      | 'listSessionChangeSteps'
      | 'readSessionLineOrigins'
      | 'listProjectDirectory'
      | 'readCodeTrail'
      | 'listCodeReviewDecisions'
      | 'setCodeReviewDecision'
      | 'clearCodeReviewDecisions'
      | 'rejectWorkspaceHunk'
      | 'inspectMainForWorktreePromotion'
      | 'inspectWorktreeForExit'
      | 'listUniversalSkills'
      | 'readUniversalSkillPreview'
      | 'readSkillChangeProposal'
      | 'resolveSkillChangeProposal'
    > {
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
  listProjectWorktrees?(
    input: ProjectWorktreeListInput,
  ): Promise<RpcResult<ProjectWorktreeOverview>>
  bindSessionWorktree?(
    input: SessionWorktreeBindInput,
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

  resolveNativeSession(input: NativeSessionResolveInput): Promise<RpcResult<SessionCatalogChange>>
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
  getRuntimePreparation(input?: RuntimePreparationGetInput): Promise<RpcResult<RuntimePreparation>>
  getDefaultSessionSettingsEditorState(
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>>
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
  readSkillDocument(
    input: SkillDocumentRead,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SkillDocument>>
  cancelSkillDocument(requestId: string): Promise<RpcResult<{ ready: true }>>
  readSkillCatalog(input: SkillCatalogRead): Promise<RpcResult<SkillCatalogPage>>
  actOnCollaboration(input: CollaborationActionInput): Promise<RpcResult<ConversationPatch>>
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
    input: ConversationSendInput,
    ownerKey?: string,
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
    input: SideChatSyncMainInput,
    ownerKey?: string,
  ): Promise<RpcResult<SideChatSyncMainReceipt>>
  readSyncSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<SideChatSyncMainReceipt | null>>
  subscribeConversation(listener: (patch: ConversationPatch, progress: boolean) => void): () => void
  subscribeSessionCatalogPush?(listener: (event: SessionCatalogPushEvent) => void): () => void
  selectCodeIntelligenceExecutable?: CodeIntelligenceBridge['selectCodeIntelligenceExecutable']
  subscribeCodeIntelligenceChanged?(listener: (event: CodeIntelligenceChanged) => void): () => void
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
  writeTerminal(
    input: TerminalWriteInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalWriteResult>>
  resizeTerminal(
    input: TerminalResizeInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalResizeResult>>
  closeTerminal(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>>
  readRemoteTerminalView?(
    input: TerminalRemoteViewInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalRemoteViewResult>>
  claimTerminalControl?(
    input: TerminalClaimControlInput,
    ownerKey?: string,
  ): Promise<RpcResult<TerminalClaimControlResult>>
  readTerminalTail?(input: TerminalTailReadInput): Promise<RpcResult<TerminalTailReadResult>>
  listProjectScripts?(input: ProjectScriptsListInput): Promise<RpcResult<ProjectScriptsListResult>>
  runProjectScript?(
    input: ProjectScriptRunInput,
    ownerKey?: string,
  ): Promise<RpcResult<ProjectScriptRunResult>>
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
  getRemoteTerminalCapabilities?(): Promise<RpcResult<RemoteTerminalCapabilities>>
}
