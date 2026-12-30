import {
  projectDirectoryListResultSchema,
  readCodeTrailResultSchema,
  codeReviewDecisionsListResultSchema,
  codeReviewDecisionSetResultSchema,
  codeReviewDecisionsClearResultSchema,
  workspaceHunkRejectResultSchema,
  attachCodeIntelligenceResultSchema,
  releaseCodeIntelligenceResultSchema,
  getCodeIntelligenceStatusResultSchema,
  reprobeCodeIntelligenceServerResultSchema,
  syncCodeIntelligenceDocumentsResultSchema,
  queryCodeLocationsResultSchema,
  readCodeHoverResultSchema,
  readCodeSymbolsResultSchema,
  searchWorkspaceTextResultSchema,
  readCodeTargetResultSchema,
  cancelCodeIntelligenceRequestResultSchema,
  sessionWorktreeMainInspectionSchema,
  sessionWorktreeExitInspectionSchema,
  listUniversalSkillsResultSchema,
  readSkillChangeProposalInputSchema,
  resolveSkillChangeProposalInputSchema,
  skillChangeProposalDetailSchema,
  resolveSkillChangeProposalResultSchema,
  universalSkillDocumentSchema,
  commentSourceResolutionSchema,
  conversationInputStateSchema,
  conversationMentionPreviewResultSchema,
  conversationMentionSearchResultSchema,
  conversationPageSchema,
  createSideChatReceiptSchema,
  defaultSessionSettingsEditorStateSchema,
  discardEmptySideChatResultSchema,
  imageReadPartSchema,
  imageWriteStateSchema,
  listSideChatsPageSchema,
  locatedSessionNavigationSchema,
  loopBreakerActionResultSchema,
  nativeInteractionDetailsSchema,
  projectCatalogStateSchema,
  projectContextSchema,
  projectFileSchema,
  projectNameChangeSchema,
  projectScriptRunResultSchema,
  projectScriptsListResultSchema,
  projectSessionDefaultsEditorStateSchema,
  projectSessionDefaultsStateSchema,
  projectWorktreeOverviewSchema,
  providerUsageCancelResultSchema,
  providerUsageSnapshotSchema,
  remoteProjectImageChunkResultSchema,
  remoteProjectImageWireSchema,
  remoteTerminalCapabilitiesSchema,
  runtimePreparationSchema,
  sessionCatalogChangeSchema,
  sessionCatalogPageSchema,
  sessionCheckpointRestoreAndForkResultSchema,
  sessionCheckpointRestorePreviewSchema,
  sessionCheckpointRestoreResultSchema,
  sessionCheckpointsListSchema,
  sessionCreationStateSchema,
  sessionDeletePreviewSchema,
  sessionDeleteReceiptSchema,
  sessionDiffPageSchema,
  sessionChangeStepsPageSchema,
  sessionLineOriginsSchema,
  sessionForkResultSchema,
  sessionGroupDetailSchema,
  sessionGroupMutationSchema,
  sessionGroupPageSchema,
  sessionMembershipSchema,
  sessionPageSchema,
  sessionSettingsEditorStateSchema,
  sessionSettingsSaveResultSchema,
  sessionUsageSnapshotSchema,
  sessionWorktreeMutationResultSchema,
  sideChatSyncMainReceiptSchema,
  skillCatalogPageSchema,
  skillDocumentSchema,
  terminalClaimControlResultSchema,
  terminalCloseResultSchema,
  terminalListResultSchema,
  terminalRemoteViewResultSchema,
  terminalResizeResultSchema,
  terminalSummarySchema,
  terminalTailReadResultSchema,
  terminalWriteResultSchema,
  workingTreeDiffPageSchema,
  workspaceArchivePreviewSchema,
  workspaceArchiveReceiptSchema,
  workspaceChangeFilePreviewSchema,
  workspaceChangesPageSchema,
  workspaceFileSearchResultSchema,
  workspaceSearchResultSchema,
  worktreeCommitResultSchema,
  worktreeDeliveryStatusSchema,
  worktreeSquashMergeResultSchema,
  worktreeUndoMergeResultSchema,
  conversationPatchSchema,
  REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST,
  REMOTE_CONVERSATION_PATCH_RPC_METHODS,
  type RemoteAllowedRpcMethod,
} from '@pact/contracts'

type ResponseValidator = {
  safeParse: (value: unknown) => { success: true; data: unknown } | { success: false }
}

const READY_ACK_VALIDATOR = {
  safeParse: (value: unknown) =>
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Reflect.get(value, 'ready') === true
      ? { success: true, data: { ready: true as const } }
      : { success: false },
} satisfies ResponseValidator

type PatchMethod = (typeof REMOTE_CONVERSATION_PATCH_RPC_METHOD_LIST)[number]

function isPatchMethod(method: RemoteAllowedRpcMethod): method is PatchMethod {
  return REMOTE_CONVERSATION_PATCH_RPC_METHODS.has(method)
}

export interface ProposalExpectation {
  readonly sessionId: string
  readonly proposalId: string
  readonly expectedStatus?: 'applied' | 'declined'
}

export function proposalExpectation(
  method: RemoteAllowedRpcMethod,
  payload?: Record<string, unknown>,
): ProposalExpectation | null | undefined {
  if (method === 'universal-skill-proposal.read.request') {
    const parsed = readSkillChangeProposalInputSchema.safeParse(payload?.input ?? payload)
    if (!parsed.success) return null
    const { sessionId, proposalId } = parsed.data
    return { sessionId, proposalId }
  }
  if (method === 'universal-skill-proposal.resolve.request') {
    const parsed = resolveSkillChangeProposalInputSchema.safeParse(payload?.input ?? payload)
    if (!parsed.success) return null
    const { sessionId, proposalId, decision } = parsed.data
    return {
      sessionId,
      proposalId,
      expectedStatus: decision === 'confirm' ? 'applied' : 'declined',
    }
  }
  return undefined
}

export function matchesProposalResponse(value: unknown, expected: ProposalExpectation): boolean {
  if (!value || typeof value !== 'object' || !('proposal' in value)) return false
  const { proposal } = value
  if (!proposal || typeof proposal !== 'object') return false
  return (
    'id' in proposal &&
    proposal.id === expected.proposalId &&
    'sessionId' in proposal &&
    proposal.sessionId === expected.sessionId &&
    (!expected.expectedStatus ||
      ('status' in proposal &&
        proposal.status === expected.expectedStatus &&
        'resolvedAt' in proposal &&
        typeof proposal.resolvedAt === 'string' &&
        proposal.resolvedAt.length > 0))
  )
}

export function responseValidatorFor(method: RemoteAllowedRpcMethod): ResponseValidator {
  return isPatchMethod(method) ? conversationPatchSchema : RESPONSE_VALIDATORS[method]
}

const RESPONSE_VALIDATORS = {
  'project-directory.list.request': projectDirectoryListResultSchema,
  'code-trail.read.request': readCodeTrailResultSchema,
  'code-review-decisions.list.request': codeReviewDecisionsListResultSchema,
  'code-review-decisions.set.request': codeReviewDecisionSetResultSchema,
  'code-review-decisions.clear.request': codeReviewDecisionsClearResultSchema,
  'workspace-hunk.reject.request': workspaceHunkRejectResultSchema,
  'code-intelligence.attach': attachCodeIntelligenceResultSchema,
  'code-intelligence.release': releaseCodeIntelligenceResultSchema,
  'code-intelligence.status': getCodeIntelligenceStatusResultSchema,
  'code-intelligence.reprobe': reprobeCodeIntelligenceServerResultSchema,
  'code-intelligence.sync-documents': syncCodeIntelligenceDocumentsResultSchema,
  'code-intelligence.query-locations': queryCodeLocationsResultSchema,
  'code-intelligence.read-hover': readCodeHoverResultSchema,
  'code-intelligence.read-symbols': readCodeSymbolsResultSchema,
  'code-intelligence.search-text': searchWorkspaceTextResultSchema,
  'code-intelligence.read-target': readCodeTargetResultSchema,
  'code-intelligence.cancel': cancelCodeIntelligenceRequestResultSchema,
  'session-worktree.inspect-main.request': sessionWorktreeMainInspectionSchema,
  'session-worktree.inspect-exit.request': sessionWorktreeExitInspectionSchema,
  'universal-skills.list.request': listUniversalSkillsResultSchema,
  'universal-skill-preview.read.request': universalSkillDocumentSchema,
  'universal-skill-proposal.read.request': skillChangeProposalDetailSchema,
  'universal-skill-proposal.resolve.request': resolveSkillChangeProposalResultSchema,
  'runtime-preparation.get.request': runtimePreparationSchema,
  'default-session-settings.get.request': defaultSessionSettingsEditorStateSchema,
  'project-session-defaults.get.request': projectSessionDefaultsEditorStateSchema,
  'project-session-defaults.save.request': projectSessionDefaultsStateSchema,
  'project-session-defaults.reset.request': projectSessionDefaultsStateSchema,
  'project-catalog.get.request': projectCatalogStateSchema,
  'project-context.read.request': projectContextSchema,
  'project-catalog.rename.request': projectNameChangeSchema,
  'project-catalog.archive.request': projectCatalogStateSchema,
  'project-catalog.restore.request': projectCatalogStateSchema,
  'project-worktrees.list.request': projectWorktreeOverviewSchema,
  'workspace-archive.prepare.request': workspaceArchivePreviewSchema,
  'workspace-archive.read.request': workspaceArchiveReceiptSchema,
  'workspace-archive.cancel.request': workspaceArchiveReceiptSchema,
  'native-session.resolve.request': sessionCatalogChangeSchema,
  'session-catalog.get.request': sessionCatalogPageSchema,
  'session-page.get.request': sessionPageSchema,
  'session-groups.get.request': sessionGroupPageSchema,
  'session-group.get.request': sessionGroupDetailSchema,
  'session-membership.get.request': sessionMembershipSchema,
  'session-navigation.locate.request': locatedSessionNavigationSchema,
  'session-creation.state.request': sessionCreationStateSchema,
  'session-creation.prepare.request': defaultSessionSettingsEditorStateSchema,
  'session-group.create.request': sessionGroupMutationSchema,
  'session-group.update.request': sessionGroupMutationSchema,
  'session-group.move.request': sessionGroupMutationSchema,
  'session-group.dissolve.request': sessionGroupMutationSchema,
  'session-group.set.request': sessionGroupMutationSchema,
  'session.create.request': sessionCatalogChangeSchema,
  'session.rename.request': sessionCatalogChangeSchema,
  'session.mark-read.request': sessionCatalogChangeSchema,
  'session.archive.request': sessionCatalogChangeSchema,
  'session.restore.request': sessionCatalogChangeSchema,
  'session.delete.prepare.request': sessionDeletePreviewSchema,
  'session.delete.confirm.request': sessionDeleteReceiptSchema,
  'session-sidebar-hidden.set.request': sessionCatalogChangeSchema,
  'session-pin.set.request': sessionCatalogChangeSchema,
  'session-settings.get.request': sessionSettingsEditorStateSchema,
  'session-settings.save.request': sessionSettingsSaveResultSchema,
  'session-permission.save.request': sessionCatalogChangeSchema,
  'session-speed.save.request': sessionCatalogChangeSchema,
  'session-lead-model.save.request': sessionCatalogChangeSchema,
  'session.fork.request': sessionForkResultSchema,
  'workspace.deactivate.request': READY_ACK_VALIDATOR,
  'conversation.interests.request': READY_ACK_VALIDATOR,
  'conversation.get.request': conversationPageSchema,
  'conversation.input.request': conversationInputStateSchema,
  'conversation.image.write.request': imageWriteStateSchema,
  'conversation.image.read.request': imageReadPartSchema,
  'conversation.usage.get.request': sessionUsageSnapshotSchema,
  'conversation.breaker.respond.request': loopBreakerActionResultSchema,
  'native-input.read.request': nativeInteractionDetailsSchema,
  'comment-source.resolve.request': commentSourceResolutionSchema,
  'skills.read.request': skillCatalogPageSchema,
  'skills.cancel.request': READY_ACK_VALIDATOR,
  'skill-document.read.request': skillDocumentSchema,
  'skill-document.cancel.request': READY_ACK_VALIDATOR,
  'side-chat.create.request': createSideChatReceiptSchema,
  'side-chat.create-receipt.request': createSideChatReceiptSchema.nullable(),
  'side-chat.list.request': listSideChatsPageSchema,
  'side-chat.discard-empty.request': discardEmptySideChatResultSchema,
  'side-chat.sync-main.request': sideChatSyncMainReceiptSchema,
  'side-chat.sync-main-receipt.request': sideChatSyncMainReceiptSchema.nullable(),
  'project-file.read.request': projectFileSchema,
  'project-image.read.request': remoteProjectImageWireSchema,
  'project-image.chunk.request': remoteProjectImageChunkResultSchema,
  'project-preview.cancel.request': READY_ACK_VALIDATOR,
  'workspace-changes.read.request': workspaceChangesPageSchema,
  'workspace-changes.file-read.request': workspaceChangeFilePreviewSchema,
  'session-checkpoints.list.request': sessionCheckpointsListSchema,
  'session-checkpoints.preview-restore.request': sessionCheckpointRestorePreviewSchema,
  'session-checkpoints.restore.request': sessionCheckpointRestoreResultSchema,
  'session-checkpoints.restore-and-fork.request': sessionCheckpointRestoreAndForkResultSchema,
  'session-change-steps.list.request': sessionChangeStepsPageSchema,
  'workspace-changes.read-line-origins.request': sessionLineOriginsSchema,
  'session-diff.read.request': sessionDiffPageSchema,
  'session-diff.file-read.request': workspaceChangeFilePreviewSchema,
  'working-tree-diff.read.request': workingTreeDiffPageSchema,
  'working-tree-diff.file-read.request': workspaceChangeFilePreviewSchema,
  'session-worktree.bind.request': sessionWorktreeMutationResultSchema,
  'session-worktree.recreate.request': sessionWorktreeMutationResultSchema,
  'worktree-delivery.inspect.request': worktreeDeliveryStatusSchema,
  'worktree-delivery.commit.request': worktreeCommitResultSchema,
  'worktree-delivery.squash-merge.request': worktreeSquashMergeResultSchema,
  'worktree-delivery.undo-merge.request': worktreeUndoMergeResultSchema,
  'workspace-search.query.request': workspaceSearchResultSchema,
  'workspace-search.files.request': workspaceFileSearchResultSchema,
  'workspace-search.conversations.request': conversationMentionSearchResultSchema,
  'workspace-search.conversation-preview.request': conversationMentionPreviewResultSchema,
  'provider-usage.get.request': providerUsageSnapshotSchema,
  'provider-usage.refresh.request': providerUsageSnapshotSchema,
  'provider-usage.cancel.request': providerUsageCancelResultSchema,
  'terminal.capabilities.request': remoteTerminalCapabilitiesSchema,
  'terminal.list.request': terminalListResultSchema,
  'terminal.remote-view.request': terminalRemoteViewResultSchema,
  'terminal.claim-control.request': terminalClaimControlResultSchema,
  'terminal.create.request': terminalSummarySchema,
  'terminal.write.request': terminalWriteResultSchema,
  'terminal.resize.request': terminalResizeResultSchema,
  'terminal.close.request': terminalCloseResultSchema,
  'terminal.tail.request': terminalTailReadResultSchema,
  'project-scripts.list.request': projectScriptsListResultSchema,
  'project-scripts.run.request': projectScriptRunResultSchema,
} satisfies Record<Exclude<RemoteAllowedRpcMethod, PatchMethod>, ResponseValidator>

type Parsed<V extends ResponseValidator> = Extract<
  ReturnType<V['safeParse']>,
  { success: true }
>['data']
export type RemoteRpcResponseMap = {
  [M in keyof typeof RESPONSE_VALIDATORS]: Parsed<(typeof RESPONSE_VALIDATORS)[M]>
} & Record<PatchMethod, Parsed<typeof conversationPatchSchema>>
