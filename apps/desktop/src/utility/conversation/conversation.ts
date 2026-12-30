import type {
  CodeReviewDecisionsClearInput,
  CodeReviewDecisionsClearResult,
  ReadCodeTrailInput,
  ReadCodeTrailResult,
  CodeReviewDecisionsListInput,
  CodeReviewDecisionsListResult,
  CodeReviewDecisionSetInput,
  CodeReviewDecisionSetResult,
  CollaborationActionInput,
  CommentDraftRemoveInput,
  CommentDraftSaveInput,
  CommentSourceResolution,
  ConversationGetInput,
  ConversationInputState,
  ConversationInputWrite,
  ConversationPage,
  ConversationPatch,
  ConversationQueueActionInput,
  ConversationQueueEnabledInput,
  ConversationQueueReturnInput,
  ConversationReturnedInputActionInput,
  ConversationSendInput,
  ConversationStopInput,
  CreateSideChatInput,
  CreateSideChatReceipt,
  DiscardEmptySideChatInput,
  DiscardEmptySideChatResult,
  ListSideChatsInput,
  ListSideChatsPage,
  LoopBreakerActionInput,
  LoopBreakerActionResult,
  NativeAttentionPage,
  NativeAttentionReadInput,
  NativeInputRead,
  NativeInputRespond,
  NativeInteractionDetails,
  NativePermissionRespondInput,
  NativePresenceSnapshot,
  NativePresenceVersion,
  NativeQuitOperationInput,
  NativeQuitPreparation,
  ReadSideChatReceiptInput,
  ResolveLeadHandoffProposalInput,
  RevokeDelegationPolicyInput,
  RoleDelegationRespondInput,
  RpcResult,
  RuntimeAgentId,
  SessionCheckpointRestoreAndForkInput,
  SessionCheckpointRestoreAndForkResult,
  SessionCheckpointRestoreInput,
  SessionCheckpointRestorePreview,
  SessionCheckpointRestorePreviewInput,
  SessionCheckpointRestoreResult,
  SessionCheckpointsList,
  SessionCheckpointsListInput,
  SessionDeleteConfirmInput,
  SessionDeletePrepareInput,
  SessionDeletePreview,
  SessionDeleteReceipt,
  SessionChangeStepsListInput,
  SessionChangeStepsPage,
  SessionDiffFileReadInput,
  SessionDiffPage,
  SessionDiffReadInput,
  SessionLineOrigins,
  SessionLineOriginsReadInput,
  SessionForkInput,
  SessionForkResult,
  SessionCatalogPushEvent,
  SessionControlActionSummary,
  SessionNotificationEvent,
  SessionUsageGetInput,
  SessionUsageSnapshot,
  SideChatSyncMainInput,
  SideChatSyncMainReceipt,
  SkillCatalogPage,
  SkillCatalogRead,
  SkillDocument,
  SkillDocumentRead,
  WorkingTreeDiffFileReadInput,
  WorkingTreeDiffPage,
  WorkingTreeDiffReadInput,
  WorkspaceArchivePrepareInput,
  WorkspaceArchivePreview,
  WorkspaceArchiveReceipt,
  WorkspaceArchiveScope,
  WorkspaceChangeFilePreview,
  WorkspaceChangeFileReadInput,
  WorkspaceChangesPage,
  WorkspaceChangesReadInput,
  WorkspaceChangesUndoInput,
  WorkspaceHunkRejectInput,
  WorkspaceHunkRejectResult,
} from '@pact/contracts'
import type {
  ListUniversalSkillsInput,
  ReadUniversalSkillPreviewInput,
  SetUniversalSkillEnabledInput,
  ApproveUniversalSkillInput,
  ReadSkillChangeProposalInput,
  ResolveSkillChangeProposalInput,
  DeleteUniversalSkillInput,
  CreateBlankUniversalSkillInput,
  InspectRemoteSkillUrlInput,
  InspectLocalSkillDirectoryInput,
  ReadSkillImportReviewFileInput,
  InstallReviewedSkillInput,
  DiscardSkillImportReviewInput,
} from '@pact/contracts'
import type { SessionWorktreeArchiveDisposition } from '@pact/contracts'
import type {
  ConversationImage,
  ImageReadInput,
  ImageReadPart,
  ImageWriteInput,
  ImageWriteState,
} from '@pact/contracts/images'
import type {
  ConversationRepository,
  DefaultSessionSettingsRepository,
  ProjectCatalogRepository,
  SessionRepository,
} from '@pact/persistence'
import type { LogicalIpcWorkerTraffic } from '@pact/shared/logical-ipc-traffic'

import type { ProjectFileReader } from '../project-file/project-file-reader'
import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { SessionWorkspaceRootResolver } from '../session-workspace/session-workspace-root'
import type { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'
import type { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import type { ConversationImages } from './conversation-images'
import type { ConversationTerminalCoordinator } from './conversation-types'
import type { SkillAccess } from './coordinators/skills-coordinator'
import type { DiagnosticLogReaderFn } from './diagnostic-log-client'
import type { PactSkillStorage } from './pact-skills/catalog'

import { ConversationAdmissionGate } from './conversation-admission-gate'
import { patchReply } from './conversation-patch-budget'
import { ConversationRuntimeCore } from './conversation-runtime-core'
import { ArchiveAndQuitCoordinator } from './coordinators/archive-and-quit-coordinator'
import { CodeReviewCoordinator } from './coordinators/code-review-coordinator'
import { CollaborationAndHandoffCoordinator } from './coordinators/collaboration-and-handoff-coordinator'
import { ForkCoordinator } from './coordinators/fork-coordinator'
import { InteractionAndTitleCoordinator } from './coordinators/interaction-and-title-coordinator'
import { NativeRecoveryCoordinator } from './coordinators/native-recovery-coordinator'
import { RoleDelegationCoordinator } from './coordinators/role-delegation-coordinator'
import { RunExecutor } from './coordinators/run-executor'
import { SendAndSteerCoordinator } from './coordinators/send-and-steer-coordinator'
import { SideChatCoordinator } from './coordinators/side-chat-coordinator'
import { SkillsCoordinator } from './coordinators/skills-coordinator'

export type { ConversationTerminalCoordinator } from './conversation-types'

/**
 * Thin facade composing `ConversationRuntimeCore` and Pact's deep autonomous coordinators.
 *
 * All live state lives in `ConversationRuntimeCore`; admission and blocking invariants live
 * in `ConversationAdmissionGate`; single-writer output/archive lives in `RunOutputArchiver`.
 */
export class Conversation {
  private readonly core: ConversationRuntimeCore
  private readonly gate: ConversationAdmissionGate
  private readonly archiveAndQuit: ArchiveAndQuitCoordinator
  private readonly fork: ForkCoordinator
  private readonly interactions: InteractionAndTitleCoordinator
  private readonly skills: SkillsCoordinator
  private readonly recovery: NativeRecoveryCoordinator
  private readonly sendAndSteer: SendAndSteerCoordinator
  private readonly executor: RunExecutor
  private readonly collaboration: CollaborationAndHandoffCoordinator
  private readonly delegations: RoleDelegationCoordinator
  private readonly sideChats: SideChatCoordinator
  private readonly codeReview: CodeReviewCoordinator

  constructor(
    conversations: ConversationRepository,
    sessions: SessionRepository,
    projects: ProjectCatalogRepository,
    runtimePreparation: RuntimePreparation,
    projectFiles: ProjectFileReader,
    workspaceChanges?: WorkspaceChanges,
    images?: ConversationImages,
    ipcTraffic?: LogicalIpcWorkerTraffic,
    terminalCoordinator?: ConversationTerminalCoordinator,
    resolveSessionWorkspaceRoot?: SessionWorkspaceRootResolver,
    sessionWorktrees?: SessionWorktreeManager,
    readDiagnosticLogs?: DiagnosticLogReaderFn,
    defaultSettings?: DefaultSessionSettingsRepository,
    pactSkills?: PactSkillStorage,
  ) {
    this.core = new ConversationRuntimeCore(
      conversations,
      sessions,
      projects,
      runtimePreparation,
      projectFiles,
      workspaceChanges,
      images,
      ipcTraffic,
      terminalCoordinator,
      resolveSessionWorkspaceRoot,
      sessionWorktrees,
      readDiagnosticLogs,
      defaultSettings,
      pactSkills,
    )
    this.gate = new ConversationAdmissionGate(this.core)
    this.archiveAndQuit = new ArchiveAndQuitCoordinator(this.core)
    this.fork = new ForkCoordinator(this.core)
    this.codeReview = new CodeReviewCoordinator(this.core)
    this.interactions = new InteractionAndTitleCoordinator(this.core, this.codeReview)
    this.skills = new SkillsCoordinator(this.core)
    this.recovery = new NativeRecoveryCoordinator(this.core)
    this.sendAndSteer = new SendAndSteerCoordinator(this.core)
    this.executor = new RunExecutor(this.core)
    this.collaboration = new CollaborationAndHandoffCoordinator(this.core)
    this.delegations = new RoleDelegationCoordinator(this.core)
    this.sideChats = new SideChatCoordinator(this.core)

    this.core.bindCoordinators({
      gate: this.gate,
      archiveAndQuit: this.archiveAndQuit,
      fork: this.fork,
      interactions: this.interactions,
      skills: this.skills,
      recovery: this.recovery,
      sendAndSteer: this.sendAndSteer,
      executor: this.executor,
      collaboration: this.collaboration,
      delegations: this.delegations,
      sideChats: this.sideChats,
      stopSession: (sessionId) => this.stop({ sessionId, scope: 'session' }),
    })

    conversations.worktreePromotions.reconcileInterruptedOnBoot()
    conversations.archives.recover(this.core.archiveOwnerId)
    conversations.expireNativePermissions()
    conversations.recoverInterruptedRuns()
    this.core.writes.recover()
    conversations.recoverCollaborationTasks()
    conversations.recoverForkIntents()
    this.collaboration.schedulePendingRoutedContinuations()
  }

  leadCapabilityDowngradeBlocked(sessionId: string) {
    return this.gate.leadCapabilityDowngradeBlocked(sessionId)
  }

  roleReplacementBlock(sessionId: string, includeChecks = true) {
    return this.gate.roleReplacementBlock(sessionId, includeChecks)
  }

  preemptChecksForRoleReplacement(sessionId: string) {
    return this.recovery.preemptChecksForRoleReplacement(sessionId)
  }

  reconcileSessionSettingsChanged(sessionId: string, batches?: readonly string[]): Promise<void> {
    return this.core.reconcileSessionSettingsChanged(sessionId, batches)
  }

  evictIdleAdaptersForCwd(
    cwd: string,
  ): Promise<{ readonly evictedAdapters: number; readonly drained: boolean }> {
    return this.core.evictIdleAdaptersForCwd(cwd)
  }

  sessionTitleChanged(sessionId: string): void {
    this.archiveAndQuit.sessionTitleChanged(sessionId)
  }

  refreshSessionWorktreeMetadata(
    rootSessionId: string,
    action?: SessionControlActionSummary,
  ): void {
    this.core.refreshSessionWorktreeMetadata(rootSessionId, action)
  }

  async workspacePromoted(family: readonly string[]): Promise<void> {
    for (const id of family) if (id !== family[0]) this.core.handleSessionWorkspaceSwitched(id)
    await this.core.evictIdleAdaptersForSessions(new Set(family))
  }

  handleSessionWorkspaceSwitched(sessionId: string, previousWorktreePath?: string): void {
    this.core.handleSessionWorkspaceSwitched(sessionId, previousWorktreePath)
  }

  subscribeNativePresence(listener: (version: NativePresenceVersion) => void): () => void {
    return this.archiveAndQuit.subscribeNativePresence(listener)
  }

  subscribeSessionCatalogPush(listener: (event: SessionCatalogPushEvent) => void): () => void {
    return this.core.subscribeSessionCatalogPush(listener)
  }

  publishSessionCatalogPush(event: SessionCatalogPushEvent): void {
    this.core.publishSessionCatalogPush(event)
  }

  nativeMetadataChanged(): void {
    this.archiveAndQuit.nativeMetadataChanged()
  }

  nativePresenceVersion(): NativePresenceVersion {
    return this.archiveAndQuit.nativePresenceVersion()
  }

  reconcileProposalsOnStartup() {
    return this.skills.reconcileProposalsOnStartup()
  }
  initializeNativePresence(): Promise<void> {
    return this.archiveAndQuit.initializeNativePresence()
  }

  canPresentUpdateNotice(): boolean {
    return this.gate.canPresentUpdateNotice()
  }

  getNativePresence(): RpcResult<NativePresenceSnapshot> {
    return this.archiveAndQuit.getNativePresence()
  }

  readNativeAttention(input: NativeAttentionReadInput): RpcResult<NativeAttentionPage> {
    return this.archiveAndQuit.readNativeAttention(input)
  }

  prepareNativeQuit(
    input: NativeQuitOperationInput,
    otherPreparationActive = false,
  ): RpcResult<NativeQuitPreparation> {
    return this.archiveAndQuit.prepareNativeQuit(input, otherPreparationActive)
  }

  cancelNativeQuit(
    input: NativeQuitOperationInput,
  ): RpcResult<{ operationId: string; cancelled: true }> {
    return this.archiveAndQuit.cancelNativeQuit(input)
  }

  isQuitSealed(): boolean {
    return this.gate.isQuitSealed()
  }

  isTerminalQuitSealed(): boolean {
    return this.gate.isTerminalQuitSealed()
  }

  liveBackgroundAgentForSession(sessionId: string): RuntimeAgentId | undefined {
    return this.core.liveProjection.liveBackgroundAgentForSession(sessionId)
  }

  prepareWorkspaceArchive(input: WorkspaceArchivePrepareInput): RpcResult<WorkspaceArchivePreview> {
    return this.archiveAndQuit.prepareWorkspaceArchive(input)
  }

  prepareWorkspaceArchiveWithWorktreeStatus(
    input: WorkspaceArchivePrepareInput,
  ): Promise<RpcResult<WorkspaceArchivePreview>> {
    return this.archiveAndQuit.prepareWorkspaceArchiveWithWorktreeStatus(input)
  }

  readWorkspaceArchive(operationId: string): RpcResult<WorkspaceArchiveReceipt>
  readWorkspaceArchive(
    operationId: string,
    options: { reconcile?: boolean },
  ): RpcResult<WorkspaceArchiveReceipt> | Promise<RpcResult<WorkspaceArchiveReceipt>>
  readWorkspaceArchive(operationId: string, options?: { reconcile?: boolean }) {
    return this.archiveAndQuit.readWorkspaceArchive(operationId, options ?? {})
  }

  cancelWorkspaceArchive(operationId: string): RpcResult<WorkspaceArchiveReceipt> {
    return this.archiveAndQuit.cancelWorkspaceArchive(operationId)
  }

  prepareDeleteSession(input: SessionDeletePrepareInput): Promise<RpcResult<SessionDeletePreview>> {
    return this.archiveAndQuit.prepareDeleteSession(input)
  }

  confirmDeleteSession(input: SessionDeleteConfirmInput): Promise<RpcResult<SessionDeleteReceipt>> {
    return this.archiveAndQuit.confirmDeleteSession(input)
  }

  archiveWorkspace<T>(
    scope: WorkspaceArchiveScope,
    operationId: string | undefined,
    commit: (operationId: string) => RpcResult<T>,
    readCommitted: () => RpcResult<T>,
    options?: { worktreeDisposition?: SessionWorktreeArchiveDisposition | undefined },
  ): Promise<RpcResult<T>> {
    return this.archiveAndQuit.archiveWorkspace(scope, operationId, commit, readCommitted, options)
  }

  hasActiveSessionWork(sessionId: string): boolean {
    return (
      this.core.workspaceChanges?.hasSessionWork(sessionId) ||
      this.core.collaborationActions.has(sessionId) ||
      Boolean(this.gate.nativeOwnerBlock(sessionId)) ||
      this.core.triage.hasActive(sessionId) ||
      this.core.gate.hasSessionOperation(sessionId, {
        includeBackground: true,
        ignoreWorkspaceSwitch: true,
      })
    )
  }

  hasActiveWriteLeaseInRoot(canonicalRoot: string): boolean {
    return this.core.gate.hasActiveWriteLeaseInRoot(canonicalRoot)
  }

  hasActiveWorkInWorkspaceRoot(projectId: string, canonicalRoot: string): boolean {
    return this.core.gate.workspaceRootHasNativeWork(projectId, canonicalRoot)
  }

  isSessionBlockedByArchive(sessionId: string): boolean {
    return this.core.conversations.archives.blocksSession(sessionId)
  }

  forkSession(input: SessionForkInput): Promise<RpcResult<SessionForkResult>> {
    return this.fork.forkSession(input)
  }

  load(input: ConversationGetInput, allowArchived?: boolean): Promise<RpcResult<ConversationPage>> {
    return this.core.load(input, allowArchived)
  }

  getSessionUsage(input: SessionUsageGetInput): RpcResult<SessionUsageSnapshot> {
    return this.core.getSessionUsage(input)
  }

  respondLoopBreaker(input: LoopBreakerActionInput): RpcResult<LoopBreakerActionResult> {
    return this.core.respondLoopBreaker(input)
  }

  getLoopBreakerTelemetrySnapshot(sessionId: string | null) {
    return this.core.getLoopBreakerTelemetrySnapshot(sessionId)
  }

  writeImage(input: ImageWriteInput, owner: string): Promise<RpcResult<ImageWriteState>> {
    return this.core.writeImage(input, owner)
  }

  chooseImages(
    session: string,
    paths: string[],
    owner: string,
  ): Promise<RpcResult<ConversationImage[]>> {
    return this.core.chooseImages(session, paths, owner)
  }

  readImage(input: ImageReadInput, owner: string): Promise<RpcResult<ImageReadPart>> {
    return this.core.readImage(input, owner)
  }

  writeInput(input: ConversationInputWrite, ownerKey: string): RpcResult<ConversationInputState> {
    return this.core.writeInput(input, ownerKey)
  }

  releaseInputOwner(ownerKey: string): void {
    this.core.releaseInputOwner(ownerKey)
  }

  send(input: ConversationSendInput, ownerKey?: string): Promise<RpcResult<ConversationPatch>> {
    return this.sendAndSteer.sendWithOptions(input, ownerKey)
  }

  setConversationQueueEnabled(input: ConversationQueueEnabledInput): RpcResult<ConversationPatch> {
    return this.sendAndSteer.setConversationQueueEnabled(input)
  }

  resumeConversationQueue(input: ConversationQueueActionInput): RpcResult<ConversationPatch> {
    return this.sendAndSteer.resumeConversationQueue(input)
  }

  removeQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): RpcResult<ConversationPatch> {
    return this.sendAndSteer.removeQueuedConversationMessage(input)
  }

  returnQueuedConversationMessage(
    input: ConversationQueueReturnInput,
  ): RpcResult<ConversationPatch> {
    return this.sendAndSteer.returnQueuedConversationMessage(input)
  }

  steerQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.sendAndSteer.steerQueuedConversationMessage(input)
  }

  respondNativePermission(input: NativePermissionRespondInput): RpcResult<ConversationPatch> {
    return this.interactions.respondNativePermission(input)
  }

  readNativeInput(input: NativeInputRead): RpcResult<NativeInteractionDetails> {
    return this.interactions.readNativeInput(input)
  }

  respondNativeInput(input: NativeInputRespond): RpcResult<ConversationPatch> {
    return this.interactions.respondNativeInput(input)
  }

  confirmNativeInputURL(input: NativeInputRead): RpcResult<ConversationPatch> {
    return this.interactions.confirmNativeInputURL(input)
  }

  readWorkspaceChanges(input: WorkspaceChangesReadInput): Promise<RpcResult<WorkspaceChangesPage>> {
    return this.core.readWorkspaceChanges(input)
  }

  readWorkspaceChangeFile(
    input: WorkspaceChangeFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.core.readWorkspaceChangeFile(input, options)
  }

  undoWorkspaceChanges(
    input: WorkspaceChangesUndoInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<ConversationPatch>> {
    return this.core.undoWorkspaceChanges(input, options)
  }

  listSessionCheckpoints(input: SessionCheckpointsListInput): RpcResult<SessionCheckpointsList> {
    return this.core.listSessionCheckpoints(input)
  }

  previewSessionCheckpointRestore(
    input: SessionCheckpointRestorePreviewInput,
  ): Promise<RpcResult<SessionCheckpointRestorePreview>> {
    return this.core.previewSessionCheckpointRestore(input)
  }

  restoreSessionCheckpoint(
    input: SessionCheckpointRestoreInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<SessionCheckpointRestoreResult>> {
    return this.core.restoreSessionCheckpoint(input, options)
  }

  restoreAndForkSessionCheckpoint(
    input: SessionCheckpointRestoreAndForkInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>> {
    return this.fork.restoreAndForkCheckpoint(input, options)
  }

  listSessionChangeSteps(input: SessionChangeStepsListInput): RpcResult<SessionChangeStepsPage> {
    try {
      if (!this.core.workspaceChanges || this.core.disposed)
        throw new Error('Session change steps are unavailable.')
      return { ok: true, value: this.core.workspaceChanges.listSessionChangeSteps(input) }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async readSessionLineOrigins(
    input: SessionLineOriginsReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<SessionLineOrigins>> {
    try {
      if (!this.core.workspaceChanges || this.core.disposed)
        throw new Error('Session line origins are unavailable.')
      return {
        ok: true,
        value: await this.core.workspaceChanges.readSessionLineOrigins(input, options),
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async readSessionDiff(input: SessionDiffReadInput): Promise<RpcResult<SessionDiffPage>> {
    try {
      if (!this.core.workspaceChanges) throw new Error('Session Diff is unavailable.')
      return { ok: true, value: await this.core.workspaceChanges.readSessionDiff(input) }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async readSessionDiffFile(
    input: SessionDiffFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    try {
      if (!this.core.workspaceChanges) throw new Error('Session Diff is unavailable.')
      return {
        ok: true,
        value: await this.core.workspaceChanges.readSessionDiffFile(input, options),
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async readWorkingTreeDiff(
    input: WorkingTreeDiffReadInput,
  ): Promise<RpcResult<WorkingTreeDiffPage>> {
    try {
      if (!this.core.workspaceChanges) throw new Error('Working tree diff is unavailable.')
      return { ok: true, value: await this.core.workspaceChanges.readWorkingTreeDiff(input) }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async readWorkingTreeDiffFile(
    input: WorkingTreeDiffFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    try {
      if (!this.core.workspaceChanges) throw new Error('Working tree diff is unavailable.')
      return {
        ok: true,
        value: await this.core.workspaceChanges.readWorkingTreeDiffFile(input, options),
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  readCodeTrail(
    input: ReadCodeTrailInput,
    remoteRestricted = false,
  ): Promise<RpcResult<ReadCodeTrailResult>> {
    return this.codeReview.readCodeTrail(input, remoteRestricted)
  }

  listCodeReviewDecisions(
    input: CodeReviewDecisionsListInput,
    remoteRestricted = false,
  ): Promise<RpcResult<CodeReviewDecisionsListResult>> {
    return this.codeReview.listDecisions(input, remoteRestricted)
  }

  setCodeReviewDecision(
    input: CodeReviewDecisionSetInput,
    remoteRestricted = false,
  ): Promise<RpcResult<CodeReviewDecisionSetResult>> {
    return this.codeReview.setDecision(input, remoteRestricted)
  }

  clearCodeReviewDecisions(
    input: CodeReviewDecisionsClearInput,
    remoteRestricted = false,
  ): Promise<RpcResult<CodeReviewDecisionsClearResult>> {
    return this.codeReview.clearDecisions(input, remoteRestricted)
  }

  rejectWorkspaceHunk(
    input: WorkspaceHunkRejectInput,
    remoteRestricted = false,
  ): Promise<RpcResult<WorkspaceHunkRejectResult>> {
    return this.codeReview.rejectHunk(input, remoteRestricted)
  }

  actOnCollaboration(input: CollaborationActionInput): Promise<RpcResult<ConversationPatch>> {
    return this.collaboration.actOnCollaboration(input)
  }

  respondRoleDelegation(input: RoleDelegationRespondInput): Promise<RpcResult<ConversationPatch>> {
    return this.delegations.respond(input)
  }

  revokeDelegationPolicy(input: RevokeDelegationPolicyInput): RpcResult<ConversationPatch> {
    return this.delegations.revokePolicy(input)
  }

  resolveLeadHandoffProposal(input: ResolveLeadHandoffProposalInput): RpcResult<ConversationPatch> {
    try {
      const patch = this.core.conversations.resolveLeadHandoffProposal(input)
      return patchReply(this.core.publish(patch))
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  cancelSkillCatalog(sessionId: string): void {
    this.skills.cancelSkillCatalog(sessionId)
  }

  cancelSkillDocument(requestId: string, callerKey?: string): void {
    this.skills.cancelSkillDocument(requestId, callerKey)
  }

  readSkillDocument(
    input: SkillDocumentRead,
    options?: SkillAccess,
  ): Promise<RpcResult<SkillDocument>> {
    return this.skills.readSkillDocument(input, options)
  }

  listUniversalSkills(input: ListUniversalSkillsInput, _options?: SkillAccess) {
    return this.skills.listUniversalSkills(input)
  }
  readUniversalSkillPreview(input: ReadUniversalSkillPreviewInput, options?: SkillAccess) {
    return this.skills.readUniversalSkillPreview(input, options)
  }
  setUniversalSkillEnabled(input: SetUniversalSkillEnabledInput, options?: SkillAccess) {
    return this.skills.setUniversalSkillEnabled(input, options)
  }
  approveUniversalSkill(input: ApproveUniversalSkillInput, options?: SkillAccess) {
    return this.skills.approveUniversalSkill(input, options)
  }
  readSkillChangeProposal(input: ReadSkillChangeProposalInput, _options?: SkillAccess) {
    return this.skills.readSkillChangeProposal(input)
  }
  resolveSkillChangeProposal(input: ResolveSkillChangeProposalInput, _options?: SkillAccess) {
    return this.skills.resolveSkillChangeProposal(input)
  }
  deleteUniversalSkill(input: DeleteUniversalSkillInput, options?: SkillAccess) {
    return this.skills.deleteUniversalSkill(input, options)
  }
  createBlankUniversalSkill(input: CreateBlankUniversalSkillInput, options?: SkillAccess) {
    return this.skills.createBlankUniversalSkill(input, options)
  }
  inspectRemoteSkillUrl(input: InspectRemoteSkillUrlInput, options?: SkillAccess) {
    return this.skills.inspectRemoteSkillUrl(input, options)
  }
  inspectLocalSkillDirectory(input: InspectLocalSkillDirectoryInput, options?: SkillAccess) {
    return this.skills.inspectLocalSkillDirectory(input, options)
  }
  readSkillImportReviewFile(input: ReadSkillImportReviewFileInput, options?: SkillAccess) {
    return this.skills.readSkillImportReviewFile(input, options)
  }
  installReviewedSkill(input: InstallReviewedSkillInput, options?: SkillAccess) {
    return this.skills.installReviewedSkill(input, options)
  }
  discardSkillImportReview(input: DiscardSkillImportReviewInput, options?: SkillAccess) {
    return this.skills.discardSkillImportReview(input, options)
  }
  readSkillCatalog(
    input: SkillCatalogRead,
    _options?: SkillAccess,
  ): Promise<RpcResult<SkillCatalogPage>> {
    return this.skills.readSkillCatalog(input)
  }

  stop(input: ConversationStopInput): RpcResult<ConversationPatch> {
    return this.recovery.stop(input)
  }

  recoverOccupiedNativeContext(
    input: import('@pact/contracts').RecoverOccupiedContextInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return this.recovery.recoverOccupiedNativeContext(input)
  }

  resolveReturnedInput(input: ConversationReturnedInputActionInput): RpcResult<ConversationPatch> {
    return this.recovery.resolveReturnedInput(input)
  }

  saveCommentDraft(
    input: CommentDraftSaveInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<ConversationPatch>> {
    return this.interactions.saveCommentDraft(input, options)
  }

  removeCommentDraft(input: CommentDraftRemoveInput): RpcResult<ConversationPatch> {
    return this.interactions.removeCommentDraft(input)
  }

  resolveCommentSource(
    sessionId: string,
    commentId: string,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<CommentSourceResolution>> {
    return this.interactions.resolveCommentSource(sessionId, commentId, options)
  }

  setInterests(sessionIds: string[]): RpcResult<{ ready: true }> {
    return this.core.setInterests(sessionIds)
  }

  diagnostics() {
    return this.core.diagnostics()
  }

  subscribe(listener: (patch: ConversationPatch, progress: boolean) => void): () => void {
    return this.core.subscribe(listener)
  }

  subscribeNotifications(listener: (event: SessionNotificationEvent) => void): () => void {
    return this.core.subscribeNotifications(listener)
  }

  dispose(shutdown?: { flushDeadlineAt?: number }): Promise<void> {
    const imports = this.skills.dispose()
    return Promise.all([imports, this.archiveAndQuit.dispose(shutdown)]).then(() => undefined)
  }

  createSideChat(input: CreateSideChatInput): Promise<RpcResult<CreateSideChatReceipt>> {
    return this.sideChats.createSideChat(input)
  }

  async readCreateSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<CreateSideChatReceipt | null>> {
    return this.sideChats.readCreateSideChatReceipt(input)
  }

  async listSideChats(input: ListSideChatsInput): Promise<RpcResult<ListSideChatsPage>> {
    return this.sideChats.listSideChats(input)
  }

  async discardEmptySideChat(
    input: DiscardEmptySideChatInput,
  ): Promise<RpcResult<DiscardEmptySideChatResult>> {
    return this.sideChats.discardEmptySideChat(input)
  }

  async readSyncSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<SideChatSyncMainReceipt | null>> {
    return this.sideChats.readSyncSideChatReceipt(input)
  }

  syncSideChatToMain(
    input: SideChatSyncMainInput,
    ownerKey?: string,
  ): Promise<RpcResult<SideChatSyncMainReceipt>> {
    return this.sideChats.syncSideChatToMain(input, ownerKey)
  }
}
