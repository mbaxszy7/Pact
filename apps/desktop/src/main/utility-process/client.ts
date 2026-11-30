import { app, utilityProcess, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

import type {
  ActiveAgentPairInput,
  WorkspaceArchivePrepareInput,
  WorkspaceArchiveOperationInput,
  WorkspaceArchivePreview,
  WorkspaceArchiveReceipt,
  AppError,
  CollaborationAction,
  CollaborationActionInput,
  CommentDraftRemoveInput,
  CommentDraftSaveInput,
  CommentSourceResolution,
  ConversationGetInput,
  ConversationInputWrite,
  ConversationInputState,
  ConversationPage,
  ConversationPatch,
  ConversationRetryInput,
  ConversationSendInput,
  ConversationStopInput,
  ConversationQueueActionInput,
  ConversationQueueReturnInput,
  ConversationQueueEnabledInput,
  CreateSideChatInput,
  CreateSideChatReceipt,
  DiscardEmptySideChatInput,
  DiscardEmptySideChatResult,
  ListSideChatsInput,
  ListSideChatsPage,
  NativeContextRebuildInput,
  ReadSideChatReceiptInput,
  SideChatSyncMainInput,
  SideChatSyncMainReceipt,
  PeerProposalAcceptInput,
  PeerProposalDismissInput,
  DefaultSessionSettingsEditorState,
  DefaultSessionSettingsSaveInput,
  DefaultSessionSettingsState,
  ProviderUsageCancelResult,
  ProviderUsageReadInput,
  ProviderUsageSnapshot,
  ProviderUsageUtilityCancelInput,
  ProviderUsageUtilityRefreshInput,
  ProjectArchiveInput,
  ProjectCatalogState,
  ProjectDirectoryAddInput,
  ProjectNameChange,
  ProjectContext,
  ProjectContextInput,
  ProjectFile,
  ProjectFileReadInput,
  RpcResult,
  RuntimeExecutablePathUpdate,
  RuntimeHealth,
  RuntimePreparation,
  RuntimePreparationGetInput,
  SessionArchiveInput,
  SessionSidebarHiddenInput,
  SessionCatalogChange,
  SessionCatalogPage,
  SessionCatalogPageInput,
  SessionCreateInput,
  SessionPage,
  SessionPageInput,
  SessionGroupPage,
  SessionGroupPageInput,
  SessionGroupDetail,
  SessionGroupDetailInput,
  SessionMembership,
  SessionMembershipInput,
  LocateSessionNavigationInput,
  LocatedSessionNavigation,
  SessionCreationState,
  SessionCreationStateInput,
  CreateSessionGroupInput,
  UpdateSessionGroupInput,
  MoveSessionGroupInput,
  DissolveSessionGroupInput,
  SetSessionGroupInput,
  SessionGroupMutation,
  SessionNotificationEvent,
  SessionForkInput,
  SessionForkResult,
  SessionCreationPrepareInput,
  SessionMarkReadInput,
  SessionRenameInput,
  SessionSettingsEditorState,
  SessionSettingsSaveResult,
  SessionSettingsInput,
  SessionSettingsSaveInput,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  UtilityRequest,
  UtilityResponse,
  SchedulingSettings,
  SchedulingSettingsSave,
  SchedulingState,
  SchedulingStateInput,
  SchedulingActivityRead,
  SchedulingActivityPage,
  RelayCredentialReceipt,
  RelayCredentialRemove,
  RelayCredentialReveal,
  RelayCredentialRevealed,
  RelayCredentialSave,
  RelayCredentialStored,
  RelayCredentialWrite,
} from '@pact/contracts'

import {
  RELAY_CREDENTIAL_TIMEOUT_MS,
  rpcResultSchema,
  nativePresenceSnapshotSchema,
  nativeAttentionPageSchema,
  sessionCatalogChangeSchema,
  nativeSessionOpenedResultSchema,
  nativeJumpListSuppressionResultSchema,
  nativeQuitPreparationSchema,
  nativeQuitCancelledResultSchema,
  type NativePresenceSnapshot,
  type NativePresenceVersion,
  type NativeSessionRow,
  type NativeAttentionReadInput,
  type NativeAttentionPage,
  type NativeSessionResolveInput,
  type NativeSessionOpenInput,
  type NativeJumpListSuppressionInput,
  type NativeQuitOperationInput,
  type NativeQuitPreparation,
  type NativeResultSchema,
  NATIVE_METADATA_TIMEOUT_MS,
  type TerminalCloseInput,
  type TerminalCloseResult,
  type TerminalCreateInput,
  type TerminalListInput,
  type TerminalListResult,
  type TerminalOutputEvent,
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
  utilityEventSchema,
  utilityResponseSchema,
  utilityRequestSchema,
  diagnosticPacketSchema,
  runtimeStartupFailureAckSchema,
  directoryFileOperationMessageSchema,
  workspaceStorageRootSchema,
  WORKSPACE_OPERATION_TIMEOUT_MS as WORKSPACE_UNDO_TIMEOUT_MS,
} from '@pact/contracts'

import type { DiagnosticLogs } from '../modules/diagnostics'

import {
  hasLogicalIpcFixtureNonce,
  LogicalIpcTrafficCollector,
  LogicalIpcWorkerTraffic,
  logicalIpcTrafficSnapshot,
} from '../../shared/logical-ipc-traffic'
import { RelayCredentialCrypto } from '../modules/settings/relay-credential-crypto'
import { AgyStorageOperations } from './agy-storage-operations'
import { DirectoryFileOperations } from './directory-file-operations'
import {
  createWorkspaceChangesClientMethods,
  type WorkspaceChangesUtilityClientMethods,
} from './workspace-changes-client'

const REQUEST_TIMEOUT_MS = 2_000
const STARTUP_TIMEOUT_MS = 10_000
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
const diagnosticUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu.test(value)

const DIRECTORY_REQUEST_LIMIT = 20

export interface UtilityProcessStartOptions {
  traffic?: LogicalIpcWorkerTraffic
  databaseFile: string
  migrationsFolder: string
  workspaceStorageRoot?: string
  simulateAppearanceWriteFailure?: boolean
  onExit?: () => void
  diagnostics?: Pick<DiagnosticLogs, 'identity' | 'record' | 'attachUtility' | 'acceptUtility'>
  onStartupFailed?: (failure: import('@pact/contracts').RuntimeStartupFailure) => void
}

type WithoutRequestId<Request> = Request extends unknown ? Omit<Request, 'requestId'> : never

export type UtilityRequestPayload = WithoutRequestId<UtilityRequest>

export type UtilityTransportResult =
  | { kind: 'response'; response: UtilityResponse }
  | { kind: 'not-sent'; error: AppError }
  | { kind: 'unknown-delivery'; error: AppError }

export type NativeQuitPreparationAttempt =
  | { kind: 'not-sent'; error: AppError }
  | { kind: 'attempted'; result: RpcResult<NativeQuitPreparation> }

export interface UtilityProcessClient extends WorkspaceChangesUtilityClientMethods {
  getSchedulingState(input: SchedulingStateInput): Promise<RpcResult<SchedulingState>>
  getSchedulingSettings(): Promise<RpcResult<SchedulingSettings>>
  saveSchedulingSettings(input: SchedulingSettingsSave): Promise<RpcResult<SchedulingSettings>>
  /** Encrypted write only; the plaintext key is handled by the Main crypto module. */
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
  readNativeInput(
    input: import('@pact/contracts').NativeInputRead,
  ): Promise<RpcResult<import('@pact/contracts').NativeInteractionDetails>>
  respondNativeInput(
    input: import('@pact/contracts').NativeInputRespond,
  ): Promise<RpcResult<ConversationPatch>>
  confirmNativeInputURL(
    input: import('@pact/contracts').NativeInputRead,
  ): Promise<RpcResult<ConversationPatch>>
  respondNativePermission(
    input: import('@pact/contracts').NativePermissionRespondInput,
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
  readSkillDocument(
    input: import('@pact/contracts').SkillDocumentRead,
  ): Promise<RpcResult<import('@pact/contracts').SkillDocument>>
  cancelSkillDocument(requestId: string): Promise<RpcResult<{ ready: true }>>
  readSkillCatalog(
    input: import('@pact/contracts').SkillCatalogRead,
  ): Promise<RpcResult<import('@pact/contracts').SkillCatalogPage>>
  actOnCollaboration(
    input: import('@pact/contracts').CollaborationActionInput,
  ): Promise<RpcResult<ConversationPatch>>
  answerRelayDecision(
    input: import('@pact/contracts').RelayDecisionAnswer,
  ): Promise<RpcResult<import('@pact/contracts').RelayDecisionReceipt>>
  continuePreparedConversationInput(
    input: import('@pact/contracts').PreparedInputContinue,
  ): Promise<RpcResult<ConversationPatch>>
  getRelayDecisionReceipt(
    input: import('@pact/contracts').RelayDecisionReceiptRead,
  ): Promise<RpcResult<import('@pact/contracts').RelayDecisionReceipt>>
  getConversation(input: ConversationGetInput): Promise<RpcResult<ConversationPage>>
  writeConversationImage(
    input: import('@pact/contracts').ImageWriteInput,
    ownerKey: string,
  ): Promise<RpcResult<import('@pact/contracts').ImageWriteState>>
  chooseConversationImages(
    sessionId: string,
    paths: string[],
    ownerKey: string,
  ): Promise<RpcResult<import('@pact/contracts').ConversationImage[]>>
  readConversationImage(
    input: import('@pact/contracts').ImageReadInput,
    ownerKey: string,
  ): Promise<RpcResult<import('@pact/contracts').ImageReadPart>>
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
  settlement(): Promise<void>
}

interface InFlightRequest {
  readonly child: UtilityProcess
  readonly expectedResponseType: UtilityResponse['type']
  readonly resolve: (result: UtilityTransportResult) => void
  readonly timeout: ReturnType<typeof setTimeout>
  sent: boolean
  startedAt: number
  diagnostic: import('@pact/contracts').DiagnosticEvent
}

class ElectronUtilityProcessClient implements UtilityProcessClient {
  async forkSession(input: SessionForkInput): Promise<RpcResult<SessionForkResult>> {
    const result = await this.request(
      { type: 'session.fork.request', input },
      'session.fork.response',
      input.action === 'prepare' ? 45_000 : 15_000,
    )
    if (result.kind !== 'response')
      return {
        ok: false,
        error: {
          ...result.error,
          ...(result.kind === 'unknown-delivery' ? { code: 'UNCERTAIN' as const } : {}),
        },
      }
    return result.response.type === 'session.fork.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected fork response.' } }
  }
  private readonly utilityScriptPath = join(__dirname, 'utility/index.js')
  private readonly directoryOperations = new DirectoryFileOperations(
    join(dirname(this.utilityScriptPath), 'workspace-directory-worker.js'),
  )
  private readonly agyStorageOperations = new AgyStorageOperations(
    join(dirname(this.utilityScriptPath), 'agy-storage-child.js'),
    { isPackaged: app.isPackaged },
  )
  private readonly directoryRequests = new Map<
    string,
    { child: UtilityProcess; controller: AbortController }
  >()
  private shutdownTask:
    | Promise<
        RpcResult<{
          flushed: true
          unconfirmedTerminals?: number | undefined
        }>
      >
    | undefined
  private child: UtilityProcess | undefined
  private readyChild: UtilityProcess | undefined
  private startupDeadline: number | undefined
  private startupWait:
    | {
        child: UtilityProcess
        promise: Promise<RpcResult<{ ready: true }>>
        resolve: (result: RpcResult<{ ready: true }>) => void
        timeout: ReturnType<typeof setTimeout>
      }
    | undefined
  private terminatingChild: UtilityProcess | undefined
  private startupFailure: import('@pact/contracts').RuntimeStartupFailure | undefined
  private restartOptions: UtilityProcessStartOptions | undefined
  private sessionOrganizationRecovery:
    | { kind: 'creation'; projectId: string; sessionId: string }
    | {
        kind: 'group'
        projectId: string
        groupId?: string | undefined
        sessionId?: string | undefined
      }
    | undefined
  private startupFailureCallback: UtilityProcessStartOptions['onStartupFailed']
  private diagnostics: UtilityProcessStartOptions['diagnostics']
  private traffic: LogicalIpcTrafficCollector | undefined
  private workerTraffic: LogicalIpcWorkerTraffic | undefined
  private navigationRead:
    | {
        child: UtilityProcess
        id: string
        type: UtilityResponse['type']
        barrierIds: string[]
      }
    | undefined
  private readonly inFlightRequests = new Map<string, InFlightRequest>()
  private readonly conversationListeners = new Set<
    (patch: ConversationPatch, progress: boolean) => void
  >()
  private readonly sessionNotificationListeners = new Set<
    (event: SessionNotificationEvent) => void
  >()
  private readonly nativePresenceListeners = new Set<(version: NativePresenceVersion) => void>()
  private readonly schedulingListeners = new Set<() => void>()
  private readonly relayCrypto = new RelayCredentialCrypto()
  private readonly nativeQuitRecentListeners = new Set<
    (version: NativePresenceVersion, sessions: NativeSessionRow[]) => void
  >()
  private readonly terminalOutputListeners = new Set<(event: TerminalOutputEvent) => void>()
  private readonly terminalStateListeners = new Set<(event: TerminalStateEvent) => void>()
  private readonly trackedTerminals = new Map<string, TerminalSummary>()

  getNativePresence(): Promise<RpcResult<NativePresenceSnapshot>> {
    return this.nativeRequest(
      { type: 'native-presence.read.request' },
      'native-presence.read.response',
      nativePresenceSnapshotSchema,
    )
  }

  readNativeAttention(input: NativeAttentionReadInput): Promise<RpcResult<NativeAttentionPage>> {
    return this.nativeRequest(
      { type: 'native-attention.read.request', input },
      'native-attention.read.response',
      nativeAttentionPageSchema,
    )
  }

  resolveNativeSession(input: NativeSessionResolveInput): Promise<RpcResult<SessionCatalogChange>> {
    return this.nativeRequest(
      { type: 'native-session.resolve.request', input },
      'native-session.resolve.response',
      sessionCatalogChangeSchema,
    )
  }

  recordNativeSessionOpened(input: NativeSessionOpenInput): Promise<RpcResult<{ recorded: true }>> {
    return this.nativeRequest(
      { type: 'native-session.opened.request', input },
      'native-session.opened.response',
      nativeSessionOpenedResultSchema,
    )
  }

  updateNativeJumpListSuppression(
    input: NativeJumpListSuppressionInput,
  ): Promise<RpcResult<{ updated: true }>> {
    return this.nativeRequest(
      { type: 'native-jump-list.suppression.request', input },
      'native-jump-list.suppression.response',
      nativeJumpListSuppressionResultSchema,
    )
  }

  async prepareNativeQuit(input: NativeQuitOperationInput): Promise<NativeQuitPreparationAttempt> {
    if (!this.child || this.readyChild !== this.child)
      return {
        kind: 'not-sent',
        error: ElectronUtilityProcessClient.unavailable(
          'Pact background service is not ready to exit.',
        ),
      }
    const result = await this.request(
      { type: 'native-quit.prepare.request', input },
      'native-quit.prepare.response',
      NATIVE_METADATA_TIMEOUT_MS,
    )
    return result.kind === 'not-sent'
      ? result
      : {
          kind: 'attempted',
          result: ElectronUtilityProcessClient.toNativeResult(
            result,
            'native-quit.prepare.response',
            nativeQuitPreparationSchema,
          ),
        }
  }

  cancelNativeQuit(
    input: NativeQuitOperationInput,
  ): Promise<RpcResult<{ operationId: string; cancelled: true }>> {
    return this.nativeRequest(
      { type: 'native-quit.cancel.request', input },
      'native-quit.cancel.response',
      nativeQuitCancelledResultSchema,
    )
  }

  subscribeNativePresence(listener: (version: NativePresenceVersion) => void): () => void {
    this.nativePresenceListeners.add(listener)
    return () => this.nativePresenceListeners.delete(listener)
  }

  subscribeNativeQuitRecent(
    listener: (version: NativePresenceVersion, sessions: NativeSessionRow[]) => void,
  ): () => void {
    this.nativeQuitRecentListeners.add(listener)
    return () => this.nativeQuitRecentListeners.delete(listener)
  }

  private async nativeRequest<Value>(
    payload: UtilityRequestPayload,
    responseType: UtilityResponse['type'],
    schema: NativeResultSchema<Value>,
  ): Promise<RpcResult<Value>> {
    const result = await this.request(payload, responseType, NATIVE_METADATA_TIMEOUT_MS)
    return ElectronUtilityProcessClient.toNativeResult(result, responseType, schema)
  }

  private static toNativeResult<Value>(
    result: UtilityTransportResult,
    responseType: UtilityResponse['type'],
    schema: NativeResultSchema<Value>,
  ): RpcResult<Value> {
    if (result.kind !== 'response')
      return {
        ok: false,
        error: {
          ...result.error,
          ...(result.kind === 'unknown-delivery' ? { code: 'UNCERTAIN' as const } : {}),
        },
      }
    if (result.response.type !== responseType || !('result' in result.response))
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Invalid native metadata response.' },
      }
    const parsed = rpcResultSchema(schema).safeParse(result.response.result)
    return parsed.success
      ? parsed.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid native metadata response.' } }
  }

  start(options: UtilityProcessStartOptions): void {
    if (this.child) return
    if (options.databaseFile !== ':memory:' && !isAbsolute(options.databaseFile)) {
      throw new TypeError('Runtime database path must be absolute or :memory:.')
    }
    if (!isAbsolute(options.migrationsFolder)) {
      throw new TypeError('Runtime migrations folder must be absolute.')
    }
    if (options.workspaceStorageRoot && !isAbsolute(options.workspaceStorageRoot))
      throw new TypeError('Workspace storage must be an absolute private path.')
    if (options.workspaceStorageRoot) workspaceStorageRootSchema.parse(options.workspaceStorageRoot)

    this.restartOptions = options
    this.diagnostics = options.diagnostics
    this.shutdownTask = undefined
    this.trackedTerminals.clear()
    this.terminatingChild = undefined
    this.readyChild = undefined
    this.startupDeadline = performance.now() + STARTUP_TIMEOUT_MS
    this.startupFailure = undefined
    this.startupFailureCallback = options.onStartupFailed
    const startedChild = utilityProcess.fork(
      this.utilityScriptPath,
      [
        options.databaseFile,
        options.migrationsFolder,
        options.simulateAppearanceWriteFailure ? '1' : '0',
        options.workspaceStorageRoot ?? '',
        options.diagnostics ? JSON.stringify(options.diagnostics.identity) : '',
        process.platform === 'win32'
          ? join(
              app.isPackaged ? process.resourcesPath : dirname(__dirname),
              'native',
              `owned-process-group-win32-${process.arch}.exe`,
            )
          : '',
        process.platform === 'darwin' || process.platform === 'win32'
          ? join(
              app.isPackaged ? process.resourcesPath : dirname(__dirname),
              'native',
              process.platform === 'darwin'
                ? `terminal-darwin-${process.arch}`
                : `terminal-win32-${process.arch}.exe`,
            )
          : '',
      ],
      { serviceName: 'Pact Utility Process' },
    )
    if (options.traffic) {
      this.workerTraffic = options.traffic
      this.traffic = options.traffic.collector('main-utility')
      this.directoryOperations.configureTraffic(options.traffic.collector('main-directory'))
    }
    if (this.traffic) this.traffic.advanceTransportEpoch()
    else if (
      hasLogicalIpcFixtureNonce(process.env) &&
      process.env.PACT_E2E_ROOT &&
      options.databaseFile !== ':memory:'
    ) {
      try {
        if (realpathSync(dirname(options.databaseFile)) === realpathSync(process.env.PACT_E2E_ROOT))
          this.traffic = new LogicalIpcTrafficCollector('main-utility', randomUUID())
      } catch {
        // An unproved measurement root stays disabled; absence leaves instrumentation disabled.
      }
    }
    this.agyStorageOperations.configureTraffic(this.traffic)

    this.child = startedChild
    this.diagnostics?.attachUtility(startedChild)
    this.diagnostics?.record({
      operation: 'utility',
      phase: 'started',
      ...(startedChild.pid ? { pid: startedChild.pid } : {}),
    })
    startedChild.on('message', (message) => this.receiveResponse(startedChild, message))
    startedChild.on('exit', (code) => {
      this.diagnostics?.record({
        operation: 'utility',
        phase: 'closed',
        level: this.shutdownTask ? 'info' : 'error',
        exitCode: code,
      })
      if (this.navigationRead?.child === startedChild) this.navigationRead = undefined
      this.cancelDirectoryRequests(startedChild)
      this.relayCrypto.cancelSource(startedChild)
      this.agyStorageOperations.cancelSource(startedChild)
      if (this.child !== startedChild) return
      this.child = undefined
      this.readyChild = undefined
      this.startupDeadline = undefined
      this.settleStartup(startedChild, {
        ok: false,
        error: ElectronUtilityProcessClient.unavailable(
          'Pact background service exited before finishing startup.',
        ),
      })
      this.failChildRequests(
        startedChild,
        this.startupFailureError() ??
          ElectronUtilityProcessClient.unavailable(
            `Pact background service exited unexpectedly (code ${code}).`,
          ),
      )
      options.onExit?.()
    })
  }

  waitUntilReady(): Promise<RpcResult<{ ready: true }>> {
    const startupError = this.startupFailureError()
    if (startupError) return Promise.resolve({ ok: false, error: startupError })
    const target = this.child
    if (!target || this.terminatingChild || this.shutdownTask)
      return Promise.resolve({
        ok: false,
        error: ElectronUtilityProcessClient.unavailable(
          'Pact background service is not available.',
        ),
      })
    if (this.readyChild === target) return Promise.resolve({ ok: true, value: { ready: true } })
    if (this.startupWait?.child === target) return this.startupWait.promise

    // The first wait includes fork/module loading. Only an explicit caller retry
    // starts another bounded wait; timeout never releases or restarts the child.
    this.startupDeadline ??= performance.now() + STARTUP_TIMEOUT_MS
    const completion = Promise.withResolvers<RpcResult<{ ready: true }>>()
    const timeout = setTimeout(
      () => {
        this.startupDeadline = undefined
        this.settleStartup(target, {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Pact background service took too long to start.' },
        })
      },
      Math.max(0, this.startupDeadline - performance.now()),
    )
    this.startupWait = {
      child: target,
      promise: completion.promise,
      resolve: completion.resolve,
      timeout,
    }
    return completion.promise
  }

  private settleStartup(target: UtilityProcess, result: RpcResult<{ ready: true }>): void {
    const waiting = this.startupWait
    if (waiting?.child !== target) return
    clearTimeout(waiting.timeout)
    this.startupWait = undefined
    waiting.resolve(result)
  }

  request(
    payload: UtilityRequestPayload,
    expectedResponseType: UtilityResponse['type'],
    timeoutMs = REQUEST_TIMEOUT_MS,
    navigationBarrierFor?: NonNullable<ElectronUtilityProcessClient['navigationRead']>,
  ): Promise<UtilityTransportResult> {
    const startupError = this.startupFailureError()
    if (startupError) return Promise.resolve({ kind: 'not-sent', error: startupError })
    if (
      this.terminatingChild ||
      (this.shutdownTask && payload.type !== 'runtime.shutdown.request')
    ) {
      return Promise.resolve({
        kind: 'not-sent',
        error: ElectronUtilityProcessClient.unavailable(
          'Pact background service is shutting down.',
        ),
      })
    }
    const target = this.child
    if (!target) {
      return Promise.resolve({
        kind: 'not-sent',
        error: ElectronUtilityProcessClient.unavailable('Pact background service is not running.'),
      })
    }

    const navigationRead =
      payload.type === 'session-page.get.request' ||
      payload.type === 'session-groups.get.request' ||
      payload.type === 'session-navigation.locate.request'
    const prior = this.navigationRead
    if (navigationRead && prior) {
      const busy: UtilityTransportResult = {
        kind: 'not-sent',
        error: { code: 'CONFLICT', message: 'Still loading the previous view. Try again.' },
      }
      if (
        this.inFlightRequests.has(prior.id) ||
        prior.barrierIds.length >= 2 ||
        prior.barrierIds.some((id) => this.inFlightRequests.has(id))
      )
        return Promise.resolve(busy)
      // Navigation reads and this health reply execute synchronously on the same
      // Utility message port. The reply proves that an earlier lost read settled.
      const deadline = performance.now() + timeoutMs
      return this.request(
        { type: 'runtime.health.request' },
        'runtime.health.response',
        Math.min(timeoutMs, REQUEST_TIMEOUT_MS),
        prior,
      ).then((settlement) => {
        const remaining = deadline - performance.now()
        if (
          settlement.kind !== 'response' ||
          this.child !== target ||
          this.navigationRead === prior ||
          remaining <= 0
        )
          return busy
        return this.request(payload, expectedResponseType, remaining)
      })
    }

    const requestId = randomUUID()
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        const request = this.inFlightRequests.get(requestId)
        if (request) {
          this.finishRequest(
            requestId,
            ElectronUtilityProcessClient.requestFailure(
              request,
              ElectronUtilityProcessClient.timeoutError(),
            ),
          )
        }
      }, timeoutMs)
      const request: InFlightRequest = {
        child: target,
        expectedResponseType,
        resolve,
        timeout,
        sent: false,
        startedAt: Date.now(),
        diagnostic: this.requestDiagnostic(payload, requestId),
      }
      this.inFlightRequests.set(requestId, request)
      this.diagnostics?.record(request.diagnostic)

      try {
        const packet = { ...payload, requestId }
        if (navigationRead)
          this.navigationRead = {
            child: target,
            id: requestId,
            type: expectedResponseType,
            barrierIds: [],
          }
        if (navigationBarrierFor) navigationBarrierFor.barrierIds.push(requestId)
        target.postMessage(packet)
        request.sent = true
        const traffic = this.traffic
        if (traffic) {
          try {
            const observed = utilityRequestSchema.safeParse(packet)
            if (observed.success)
              traffic.record(
                'main-utility.request',
                payload.type === 'runtime.health.request' ||
                  payload.type === 'runtime.shutdown.request'
                  ? 'control'
                  : 'business',
                packet,
              )
            else traffic.invalidate('unvalidated_message')
          } catch {
            traffic.invalidate('unvalidated_message')
          }
        }
      } catch {
        if (this.navigationRead?.id === requestId) this.navigationRead = undefined
        if (navigationBarrierFor?.barrierIds.at(-1) === requestId)
          navigationBarrierFor.barrierIds.pop()
        this.traffic?.invalidate('transport_error')
        this.finishRequest(requestId, {
          kind: 'not-sent',
          error: ElectronUtilityProcessClient.unavailable(
            'Couldn’t send the request to Pact background service.',
          ),
        })
      }
    })
  }

  async getHealth(): Promise<RpcResult<RuntimeHealth>> {
    const result = ElectronUtilityProcessClient.toHealthResult(
      await this.request({ type: 'runtime.health.request' }, 'runtime.health.response'),
    )
    return result.ok && this.traffic
      ? {
          ok: true,
          value: {
            ...result.value,
            ipcTraffic: logicalIpcTrafficSnapshot(this.traffic.snapshot(), [
              ...(this.workerTraffic
                ?.snapshots()
                .filter((owner) => owner.owner !== 'main-utility') ?? []),
              ...(result.value.ipcTraffic?.owners.filter((owner) =>
                [
                  'utility-markdown',
                  'utility-image',
                  'utility-native-json',
                  'utility-native-fork',
                  'utility-terminal',
                ].includes(owner.owner),
              ) ?? []),
            ]),
          },
        }
      : result
  }

  async getRuntimePreparation(
    input?: RuntimePreparationGetInput,
  ): Promise<RpcResult<RuntimePreparation>> {
    return ElectronUtilityProcessClient.toRuntimePreparationResult(
      await this.request(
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
      await this.request(
        { type: 'runtime-preparation.path.update.request', input },
        'runtime-preparation.response',
        RUNTIME_PREPARATION_TIMEOUT_MS,
      ),
    )
  }

  async getDefaultSessionSettingsEditorState(
    activePair?: ActiveAgentPairInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return ElectronUtilityProcessClient.toDefaultSessionSettingsEditorStateResult(
      await this.request(
        {
          type: 'default-session-settings.get.request',
          ...(activePair ? { input: { activePair } } : {}),
        },
        'default-session-settings.get.response',
        DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      ),
    )
  }

  subscribeSchedulingChanges(listener: () => void): () => void {
    if (this.schedulingListeners.size >= 1)
      throw new Error('Scheduling already has its Main subscriber.')
    this.schedulingListeners.add(listener)
    return () => {
      this.schedulingListeners.delete(listener)
    }
  }

  async getSchedulingState(input: SchedulingStateInput): Promise<RpcResult<SchedulingState>> {
    const result = await this.request(
      { type: 'scheduling.state.get.request', input },
      'scheduling.state.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'scheduling.state.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected scheduling state response.' } }
  }

  async getSchedulingSettings(): Promise<RpcResult<SchedulingSettings>> {
    const result = await this.request(
      { type: 'scheduling.settings.get.request' },
      'scheduling.settings.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'scheduling.settings.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected scheduling settings response.' },
        }
  }

  async saveSchedulingSettings(
    input: SchedulingSettingsSave,
  ): Promise<RpcResult<SchedulingSettings>> {
    const result = await this.request(
      { type: 'scheduling.settings.save.request', input },
      'scheduling.settings.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'scheduling.settings.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected scheduling settings response.' },
        }
  }

  async saveRelayApiKey(input: RelayCredentialSave): Promise<RpcResult<RelayCredentialReceipt>> {
    const target = this.child
    if (!target || this.terminatingChild || this.shutdownTask)
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      }
    return this.relayCrypto.save(input, {
      source: target,
      deadlineAt: Math.min(input.deadlineAt, Date.now() + RELAY_CREDENTIAL_TIMEOUT_MS),
      isCurrent: () => this.child === target && !this.terminatingChild && !this.shutdownTask,
      write: (encrypted) => this.writeRelayCredential(encrypted),
    })
  }

  async removeRelayApiKey(
    input: RelayCredentialRemove,
  ): Promise<RpcResult<RelayCredentialReceipt>> {
    return this.writeRelayCredential({
      operation: 'remove',
      nonce: input.nonce,
      expectedRevision: input.expectedRevision,
      deadlineAt: Math.min(input.deadlineAt, Date.now() + RELAY_CREDENTIAL_TIMEOUT_MS),
    })
  }

  async revealRelayApiKey(
    input: RelayCredentialReveal,
  ): Promise<RpcResult<RelayCredentialRevealed>> {
    const target = this.child
    if (!target || this.terminatingChild || this.shutdownTask)
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      }
    return this.relayCrypto.reveal(input, {
      source: target,
      isCurrent: () => this.child === target && !this.terminatingChild && !this.shutdownTask,
      read: (request) => this.readRelayCredential(request),
    })
  }

  private async readRelayCredential(
    input: RelayCredentialReveal,
  ): Promise<RpcResult<RelayCredentialStored>> {
    const deadlineAt = Math.min(input.deadlineAt, Date.now() + RELAY_CREDENTIAL_TIMEOUT_MS)
    if (deadlineAt <= Date.now())
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      }
    const result = await this.request(
      {
        type: 'relay.credential.read.request',
        input: { expectedRevision: input.expectedRevision, deadlineAt },
      },
      'relay.credential.read.response',
      Math.min(RELAY_CREDENTIAL_TIMEOUT_MS, deadlineAt - Date.now()),
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'relay.credential.read.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected credential response.' } }
  }

  private async writeRelayCredential(
    input: RelayCredentialWrite,
  ): Promise<RpcResult<RelayCredentialReceipt>> {
    if (input.deadlineAt <= Date.now())
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Secure credential storage is unavailable.',
        },
      }
    const result = await this.request(
      { type: 'relay.credential.write.request', input },
      'relay.credential.write.response',
      Math.min(RELAY_CREDENTIAL_TIMEOUT_MS, input.deadlineAt - Date.now()),
    )
    if (result.kind === 'unknown-delivery')
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message: 'Couldn’t confirm the API key change. Check its current status.',
        },
      }
    if (result.kind === 'not-sent') return { ok: false, error: result.error }
    return result.response.type === 'relay.credential.write.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected credential response.' } }
  }

  async readRelayCredentialReceipt(
    nonce: string,
  ): Promise<RpcResult<RelayCredentialReceipt | null>> {
    const result = await this.request(
      { type: 'relay.credential.receipt.read.request', input: { nonce } },
      'relay.credential.receipt.read.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'relay.credential.receipt.read.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected credential response.' } }
  }

  async readSchedulingActivity(
    input: SchedulingActivityRead,
  ): Promise<RpcResult<SchedulingActivityPage>> {
    const result = await this.request(
      { type: 'scheduling.activity.read.request', input },
      'scheduling.activity.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'scheduling.activity.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected scheduling activity response.' },
        }
  }

  async saveDefaultSessionSettings(
    input: DefaultSessionSettingsSaveInput,
  ): Promise<RpcResult<DefaultSessionSettingsState>> {
    return ElectronUtilityProcessClient.toDefaultSessionSaveResult(
      await this.request(
        { type: 'default-session-settings.save.request', input },
        'default-session-settings.save.response',
        DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      ),
    )
  }

  async getProviderUsage(input: ProviderUsageReadInput): Promise<RpcResult<ProviderUsageSnapshot>> {
    const result = await this.request(
      { type: 'provider-usage.get.request', input },
      'provider-usage.snapshot.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'provider-usage.snapshot.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected usage response.' } }
  }

  async refreshProviderUsage(
    input: ProviderUsageUtilityRefreshInput,
  ): Promise<RpcResult<ProviderUsageSnapshot>> {
    const result = await this.request(
      { type: 'provider-usage.refresh.request', input },
      'provider-usage.snapshot.response',
      PROVIDER_USAGE_REFRESH_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'provider-usage.snapshot.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected usage refresh response.' } }
  }

  async cancelProviderUsage(
    input: ProviderUsageUtilityCancelInput,
  ): Promise<RpcResult<ProviderUsageCancelResult>> {
    const result = await this.request(
      { type: 'provider-usage.cancel.request', input },
      'provider-usage.cancel.response',
      WORKSPACE_OPERATION_TIMEOUT_MS + 1_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'provider-usage.cancel.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected usage cancel response.' } }
  }

  async releaseProviderUsageOwner(ownerId: string): Promise<RpcResult<{ ready: true }>> {
    const result = await this.request(
      { type: 'provider-usage.release-owner.request', input: { ownerId } },
      'provider-usage.release-owner.response',
      WORKSPACE_OPERATION_TIMEOUT_MS + 1_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'provider-usage.release-owner.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected usage cleanup response.' } }
  }

  async prepareWorkspaceArchive(
    input: WorkspaceArchivePrepareInput,
  ): Promise<RpcResult<WorkspaceArchivePreview>> {
    const result = await this.request(
      { type: 'workspace-archive.prepare.request', input },
      'workspace-archive.prepare.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'workspace-archive.prepare.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid archive preview response.' } }
  }

  async readWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>> {
    const result = await this.request(
      { type: 'workspace-archive.read.request', input },
      'workspace-archive.receipt.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'workspace-archive.receipt.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid archive receipt.' } }
  }

  async cancelWorkspaceArchive(
    input: WorkspaceArchiveOperationInput,
  ): Promise<RpcResult<WorkspaceArchiveReceipt>> {
    const result = await this.request(
      { type: 'workspace-archive.cancel.request', input },
      'workspace-archive.receipt.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'workspace-archive.receipt.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid archive cancellation receipt.' } }
  }

  async getProjectCatalog(): Promise<RpcResult<ProjectCatalogState>> {
    return ElectronUtilityProcessClient.toProjectCatalogResult(
      await this.request(
        { type: 'project-catalog.get.request' },
        'project-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async readProjectContext(input: ProjectContextInput): Promise<RpcResult<ProjectContext>> {
    const result = await this.request(
      { type: 'project-context.read.request', input },
      'project-context.read.response',
      5_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'project-context.read.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid project context response.' } }
  }

  async addProjectDirectory(
    input: ProjectDirectoryAddInput,
  ): Promise<RpcResult<ProjectCatalogState>> {
    return ElectronUtilityProcessClient.toProjectCatalogResult(
      await this.request(
        { type: 'project-catalog.add.request', input },
        'project-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async archiveProject(input: ProjectArchiveInput): Promise<RpcResult<ProjectCatalogState>> {
    const result = await this.request(
      { type: 'project-catalog.archive.request', input },
      'project-catalog.response',
      20_000,
    )
    if (result.kind === 'unknown-delivery')
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message: 'The archive result is unconfirmed. Check this operation before trying again.',
        },
      }
    return ElectronUtilityProcessClient.toProjectCatalogResult(result)
  }

  async restoreProject(input: ProjectArchiveInput): Promise<RpcResult<ProjectCatalogState>> {
    return ElectronUtilityProcessClient.toProjectCatalogResult(
      await this.request(
        { type: 'project-catalog.restore.request', input },
        'project-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async renameProject(input: ProjectNameChange): Promise<RpcResult<ProjectNameChange>> {
    const result = await this.request(
      { type: 'project-catalog.rename.request', input },
      'project-catalog.rename.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind === 'unknown-delivery') {
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message: 'Reload Projects to check whether the name was saved.',
        },
      }
    }
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'project-catalog.rename.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Project rename response.' } }
  }

  async getSessionCatalog(input: SessionCatalogPageInput): Promise<RpcResult<SessionCatalogPage>> {
    return ElectronUtilityProcessClient.toSessionCatalogPageResult(
      await this.request(
        { type: 'session-catalog.get.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async getSessionPage(input: SessionPageInput): Promise<RpcResult<SessionPage>> {
    const result = await this.request(
      { type: 'session-page.get.request', input },
      'session-page.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return result.kind !== 'response'
      ? { ok: false, error: result.error }
      : result.response.type === 'session-page.response'
        ? result.response.result
        : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session page.' } }
  }

  async getSessionGroups(input: SessionGroupPageInput): Promise<RpcResult<SessionGroupPage>> {
    const result = await this.request(
      { type: 'session-groups.get.request', input },
      'session-groups.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return result.kind !== 'response'
      ? { ok: false, error: result.error }
      : result.response.type === 'session-groups.response'
        ? result.response.result
        : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session group page.' } }
  }

  async getSessionGroup(input: SessionGroupDetailInput): Promise<RpcResult<SessionGroupDetail>> {
    const result = await this.request(
      { type: 'session-group.get.request', input },
      'session-group.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-group.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (
        !reply.value.exists ||
        (reply.value.group.id === input.groupId && reply.value.group.projectId === input.projectId)
      ) {
        const pending = this.sessionOrganizationRecovery
        if (
          pending?.kind === 'group' &&
          pending.projectId === input.projectId &&
          pending.groupId === input.groupId &&
          (!pending.sessionId || !reply.value.exists)
        )
          this.sessionOrganizationRecovery = undefined
        return reply
      }
    }
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'The readback identity could not be verified.' },
    }
  }

  async getSessionMembership(input: SessionMembershipInput): Promise<RpcResult<SessionMembership>> {
    const result = await this.request(
      { type: 'session-membership.get.request', input },
      'session-membership.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-membership.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (reply.value.sessionId === input.sessionId && reply.value.projectId === input.projectId) {
        const pending = this.sessionOrganizationRecovery
        if (
          pending?.kind === 'group' &&
          pending.projectId === input.projectId &&
          pending.sessionId === input.sessionId
        )
          this.sessionOrganizationRecovery = undefined
        return reply
      }
    }
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'The readback identity could not be verified.' },
    }
  }

  async locateSessionNavigation(
    input: LocateSessionNavigationInput,
  ): Promise<RpcResult<LocatedSessionNavigation>> {
    const result = await this.request(
      { type: 'session-navigation.locate.request', input },
      'session-navigation.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return result.kind !== 'response'
      ? { ok: false, error: result.error }
      : result.response.type === 'session-navigation.response'
        ? result.response.result
        : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session location.' } }
  }

  async recoverSessionOrganization(): Promise<RpcResult<{ ready: true }>> {
    if (this.child) return this.waitUntilReady()
    const options = this.restartOptions
    if (!this.sessionOrganizationRecovery || this.shutdownTask || !options) {
      return {
        ok: false,
        error: ElectronUtilityProcessClient.unavailable(
          'Restart Pact to recover the local runtime.',
        ),
      }
    }
    // The exit handler alone clears the child. The new Utility still has to
    // acquire the writer reservation and finish ordinary startup recovery.
    this.sessionOrganizationRecovery = undefined
    try {
      this.start(options)
    } catch {
      return {
        ok: false,
        error: ElectronUtilityProcessClient.unavailable(
          'Pact could not recover the local runtime.',
        ),
      }
    }
    return this.waitUntilReady()
  }

  async getSessionCreationState(
    input: SessionCreationStateInput,
  ): Promise<RpcResult<SessionCreationState>> {
    const result = await this.request(
      { type: 'session-creation.state.request', input },
      'session-creation-state.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-creation-state.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (
        reply.value.state !== 'present' ||
        (reply.value.session.id === input.sessionId &&
          reply.value.session.projectId === input.projectId &&
          reply.value.groupId === (reply.value.session.groupId ?? null))
      ) {
        const pending = this.sessionOrganizationRecovery
        if (
          reply.value.state !== 'pending' &&
          pending?.kind === 'creation' &&
          pending.projectId === input.projectId &&
          pending.sessionId === input.sessionId
        )
          this.sessionOrganizationRecovery = undefined
        return reply
      }
    }
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'The readback identity could not be verified.' },
    }
  }

  async createSessionGroup(
    input: CreateSessionGroupInput,
  ): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.create.request', input })
  }

  async updateSessionGroup(
    input: UpdateSessionGroupInput,
  ): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.update.request', input })
  }

  async moveSessionGroup(input: MoveSessionGroupInput): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.move.request', input })
  }

  async dissolveSessionGroup(
    input: DissolveSessionGroupInput,
  ): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.dissolve.request', input })
  }

  async setSessionGroup(input: SetSessionGroupInput): Promise<RpcResult<SessionGroupMutation>> {
    return this.sessionGroupMutation({ type: 'session-group.set.request', input })
  }

  private async sessionGroupMutation(
    request: Extract<
      UtilityRequestPayload,
      {
        type:
          | 'session-group.create.request'
          | 'session-group.update.request'
          | 'session-group.move.request'
          | 'session-group.dissolve.request'
          | 'session-group.set.request'
      }
    >,
  ): Promise<RpcResult<SessionGroupMutation>> {
    const armRecovery = (): void => {
      const { input } = request
      this.sessionOrganizationRecovery = {
        kind: 'group',
        projectId: input.projectId,
        groupId: input.groupId ?? undefined,
        sessionId: 'sessionId' in input ? input.sessionId : undefined,
      }
    }
    const result = await this.request(
      request,
      'session-group-change.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind === 'not-sent') return { ok: false, error: result.error }
    if (result.kind === 'unknown-delivery') {
      armRecovery()
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    }
    if (result.response.type === 'session-group-change.response') {
      const reply = result.response.result
      if (!reply.ok) {
        if (reply.error.code === 'UNCERTAIN') armRecovery()
        return reply
      }
      const { input } = request
      const { group, session, dissolvedGroupId, sourceScope, targetScope, revision } = reply.value
      const matchesGroup = group?.id === input.groupId && group?.projectId === input.projectId
      const matchesTarget =
        targetScope?.kind === 'group'
          ? targetScope.groupId === input.groupId
          : targetScope?.kind === 'ungrouped' && input.groupId === null
      const matchesSession =
        session?.projectId === input.projectId &&
        (session.groupId ?? null) === input.groupId &&
        Boolean(sourceScope) &&
        matchesTarget
      const changed = revision === input.expectedRevision + 1
      const unchanged = revision === input.expectedRevision
      const onlyGroup =
        matchesGroup && !dissolvedGroupId && !session && !sourceScope && !targetScope
      let matches: boolean
      switch (request.type) {
        case 'session-group.create.request':
          matches =
            changed &&
            !dissolvedGroupId &&
            matchesGroup &&
            (request.input.sessionId
              ? matchesSession &&
                session?.id === request.input.sessionId &&
                sourceScope?.kind === 'ungrouped'
              : onlyGroup)
          break
        case 'session-group.update.request':
          matches =
            changed &&
            onlyGroup &&
            (request.input.name === undefined || group?.name === request.input.name) &&
            (request.input.color === undefined || group?.color === request.input.color) &&
            (request.input.collapsed === undefined || group?.collapsed === request.input.collapsed)
          break
        case 'session-group.move.request':
          matches = (changed || unchanged) && onlyGroup
          break
        case 'session-group.dissolve.request':
          matches =
            changed &&
            !group &&
            !session &&
            dissolvedGroupId === input.groupId &&
            sourceScope?.kind === 'group' &&
            sourceScope.groupId === input.groupId &&
            targetScope?.kind === 'ungrouped'
          break
        case 'session-group.set.request': {
          const sameScope =
            sourceScope?.kind === 'group'
              ? sourceScope.groupId === input.groupId
              : sourceScope?.kind === 'ungrouped' && input.groupId === null
          const matchesDissolve =
            dissolvedGroupId === undefined ||
            (changed &&
              !sameScope &&
              sourceScope?.kind === 'group' &&
              dissolvedGroupId === sourceScope.groupId)
          matches =
            !group &&
            matchesDissolve &&
            matchesSession &&
            session?.id === request.input.sessionId &&
            (sameScope ? unchanged || (changed && Boolean(request.input.placement)) : changed)
          break
        }
      }
      if (matches) return reply
    }
    armRecovery()
    return {
      ok: false,
      error: { code: 'UNCERTAIN', message: 'The Session group receipt could not be verified.' },
    }
  }

  async prepareSessionCreation(
    input: SessionCreationPrepareInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    return ElectronUtilityProcessClient.toSessionCreationResult(
      await this.request(
        { type: 'session-creation.prepare.request', input },
        'session-creation.prepare.response',
        DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      ),
    )
  }

  async createSession(input: SessionCreateInput): Promise<RpcResult<SessionCatalogChange>> {
    const armRecovery = (): void => {
      this.sessionOrganizationRecovery = {
        kind: 'creation',
        projectId: input.projectId,
        sessionId: input.sessionId,
      }
    }
    const result = await this.request(
      { type: 'session.create.request', input },
      'session-catalog.response',
      DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
    )
    if (result.kind === 'not-sent') return { ok: false, error: result.error }
    if (result.kind === 'unknown-delivery') {
      armRecovery()
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    }
    if (result.response.type === 'session-catalog.response') {
      const reply = result.response.result
      if (!reply.ok) {
        if (reply.error.code === 'UNCERTAIN') armRecovery()
        return reply
      }
      if (reply.value.kind === 'change') {
        const { session, groupRevision } = reply.value
        if (
          session.id === input.sessionId &&
          session.projectId === input.projectId &&
          (session.groupId ?? null) === (input.groupId ?? null) &&
          (input.expectedGroupRevision === undefined ||
            groupRevision === input.expectedGroupRevision + 1)
        )
          return { ok: true, value: reply.value }
      }
    }
    armRecovery()
    return {
      ok: false,
      error: { code: 'UNCERTAIN', message: 'The Session creation receipt could not be verified.' },
    }
  }

  async renameSession(input: SessionRenameInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.request(
        { type: 'session.rename.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async markSessionRead(input: SessionMarkReadInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.request(
        { type: 'session.mark-read.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async archiveSession(input: SessionArchiveInput): Promise<RpcResult<SessionCatalogChange>> {
    const result = await this.request(
      { type: 'session.archive.request', input },
      'session-catalog.response',
      input.worktreeDisposition === 'remove' ? 45_000 : 20_000,
    )
    if (result.kind === 'unknown-delivery')
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message: 'The archive result is unconfirmed. Check this operation before trying again.',
        },
      }
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(result)
  }

  async restoreSession(input: SessionArchiveInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.request(
        { type: 'session.restore.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async setSessionSidebarHidden(
    input: SessionSidebarHiddenInput,
  ): Promise<RpcResult<SessionCatalogChange>> {
    const result = await this.request(
      { type: 'session-sidebar-hidden.set.request', input },
      'session-catalog.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind === 'unknown-delivery')
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(result)
  }

  async getSessionSettings(
    input: SessionSettingsInput,
  ): Promise<RpcResult<SessionSettingsEditorState>> {
    return ElectronUtilityProcessClient.toSessionSettingsResult(
      await this.request(
        { type: 'session-settings.get.request', input },
        'session-settings.response',
        DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      ),
    )
  }

  async saveSessionSettings(
    input: SessionSettingsSaveInput,
  ): Promise<RpcResult<SessionSettingsSaveResult>> {
    return ElectronUtilityProcessClient.toSessionSettingsSaveResult(
      await this.request(
        { type: 'session-settings.save.request', input },
        'session-settings.save.response',
        DEFAULT_SESSION_SETTINGS_TIMEOUT_MS,
      ),
    )
  }

  async saveSessionPermission(
    input: SessionPermissionSaveInput,
  ): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.request(
        { type: 'session-permission.save.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async saveSessionSpeed(input: SessionSpeedSaveInput): Promise<RpcResult<SessionCatalogChange>> {
    return ElectronUtilityProcessClient.toSessionCatalogChangeResult(
      await this.request(
        { type: 'session-speed.save.request', input },
        'session-catalog.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async cancelSkillCatalog(sessionId: string): Promise<RpcResult<{ ready: true }>> {
    const result = await this.request(
      { type: 'skills.cancel.request', input: { sessionId } },
      'conversation.interests.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.interests.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected Skill cancellation receipt.' },
        }
  }

  async readSkillCatalog(
    input: import('@pact/contracts').SkillCatalogRead,
  ): Promise<RpcResult<import('@pact/contracts').SkillCatalogPage>> {
    const result = await this.request(
      { type: 'skills.read.request', input },
      'skills.page.response',
      SKILL_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'skills.page.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Skill catalog reply.' } }
  }

  async readSkillDocument(
    input: import('@pact/contracts').SkillDocumentRead,
  ): Promise<RpcResult<import('@pact/contracts').SkillDocument>> {
    const result = await this.request(
      { type: 'skill-document.read.request', input },
      'skill-document.read.response',
      SKILL_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'skill-document.read.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Skill document reply.' } }
  }

  async cancelSkillDocument(requestId: string): Promise<RpcResult<{ ready: true }>> {
    const result = await this.request(
      { type: 'skill-document.cancel.request', input: { requestId } },
      'skill-document.cancel.response',
      12_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'skill-document.cancel.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected Skill document cancellation.' },
        }
  }

  async answerRelayDecision(
    input: import('@pact/contracts').RelayDecisionAnswer,
  ): Promise<RpcResult<import('@pact/contracts').RelayDecisionReceipt>> {
    const result = await this.request(
      { type: 'relay.decision.answer.request', input },
      'relay.decision.receipt.response',
      CONVERSATION_SEND_TIMEOUT_MS,
    )
    return result.kind === 'response' && result.response.type === 'relay.decision.receipt.response'
      ? result.response.result
      : {
          ok: false,
          error:
            result.kind === 'response'
              ? { code: 'INTERNAL', message: 'Unexpected Relay receipt response.' }
              : result.error,
        }
  }

  async continuePreparedConversationInput(
    input: import('@pact/contracts').PreparedInputContinue,
  ): Promise<RpcResult<ConversationPatch>> {
    const result = await this.request(
      { type: 'conversation.prepared-input.continue.request', input },
      'conversation.prepared-input.continue.response',
      CONVERSATION_SEND_TIMEOUT_MS,
    )
    return result.kind === 'response' &&
      result.response.type === 'conversation.prepared-input.continue.response'
      ? result.response.result
      : {
          ok: false,
          error:
            result.kind === 'response'
              ? { code: 'INTERNAL', message: 'Unexpected saved input response.' }
              : result.error,
        }
  }

  async getRelayDecisionReceipt(
    input: import('@pact/contracts').RelayDecisionReceiptRead,
  ): Promise<RpcResult<import('@pact/contracts').RelayDecisionReceipt>> {
    const result = await this.request(
      { type: 'relay.decision.receipt.request', input },
      'relay.decision.receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    return result.kind === 'response' && result.response.type === 'relay.decision.receipt.response'
      ? result.response.result
      : {
          ok: false,
          error:
            result.kind === 'response'
              ? { code: 'INTERNAL', message: 'Unexpected Relay receipt response.' }
              : result.error,
        }
  }

  async actOnCollaboration(input: CollaborationActionInput): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'collaboration.action.request', input },
        'conversation.patch.response',
        COLLABORATION_ACTION_TIMEOUT_MS[input.action],
      ),
    )
  }

  async getConversation(input: ConversationGetInput): Promise<RpcResult<ConversationPage>> {
    return ElectronUtilityProcessClient.toConversationPageResult(
      await this.request(
        { type: 'conversation.get.request', input },
        'conversation.page.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async writeConversationImage(
    input: import('@pact/contracts').ImageWriteInput,
    ownerKey: string,
  ): Promise<RpcResult<import('@pact/contracts').ImageWriteState>> {
    const result = await this.request(
      { type: 'conversation.image.write.request', input, ownerKey },
      'conversation.image.write.response',
      12_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.image.write.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected image upload reply.' } }
  }
  async chooseConversationImages(
    sessionId: string,
    paths: string[],
    ownerKey: string,
  ): Promise<RpcResult<import('@pact/contracts').ConversationImage[]>> {
    const result = await this.request(
      { type: 'conversation.image.choose.request', sessionId, paths, ownerKey },
      'conversation.image.choose.response',
      30_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.image.choose.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected image selection reply.' } }
  }
  async readConversationImage(
    input: import('@pact/contracts').ImageReadInput,
    ownerKey: string,
  ): Promise<RpcResult<import('@pact/contracts').ImageReadPart>> {
    const result = await this.request(
      { type: 'conversation.image.read.request', input, ownerKey },
      'conversation.image.read.response',
      12_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.image.read.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected image read reply.' } }
  }
  async writeConversationInput(
    input: ConversationInputWrite,
    ownerKey: string,
  ): Promise<RpcResult<ConversationInputState>> {
    const result = await this.request(
      { type: 'conversation.input.request', input, ownerKey },
      'conversation.input.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.input.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected input write response.' } }
  }

  async releaseConversationInputs(ownerKey: string): Promise<RpcResult<{ ready: true }>> {
    const result = await this.request(
      { type: 'conversation.input.release-owner.request', ownerKey },
      'conversation.input.release-owner.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.input.release-owner.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected input release response.' } }
  }

  async sendConversationMessage(
    input: ConversationSendInput,
    ownerKey?: string,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.send.request', input, ...(ownerKey ? { ownerKey } : {}) },
        'conversation.patch.response',
        CONVERSATION_SEND_TIMEOUT_MS + (input.inputId ? CONVERSATION_SEND_BODY_READ_MS : 0),
      ),
    )
  }

  async steerQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.queue.steer.request', input },
        'conversation.patch.response',
        CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
      ),
    )
  }

  async returnQueuedConversationMessage(
    input: ConversationQueueReturnInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.queue.return.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async removeQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.queue.remove.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async resumeConversationQueue(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.queue.resume.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async setConversationQueueEnabled(
    input: ConversationQueueEnabledInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.queue.enabled.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async stopConversation(input: ConversationStopInput): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.stop.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async acceptPeerProposal(input: PeerProposalAcceptInput): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'peer-proposal.accept.request', input },
        'conversation.patch.response',
        CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
      ),
    )
  }

  async dismissPeerProposal(
    input: PeerProposalDismissInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'peer-proposal.dismiss.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async respondNativePermission(
    input: import('@pact/contracts').NativePermissionRespondInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'native-permission.respond.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async readNativeInput(
    input: import('@pact/contracts').NativeInputRead,
  ): Promise<RpcResult<import('@pact/contracts').NativeInteractionDetails>> {
    const response = await this.request(
      { type: 'native-input.read.request', input },
      'native-input.read.response',
      5000,
    )
    if (response.kind !== 'response') return { ok: false, error: response.error }
    return response.response.type === 'native-input.read.response'
      ? response.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'The native input response was invalid.' },
        }
  }

  async respondNativeInput(
    input: import('@pact/contracts').NativeInputRespond,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'native-input.respond.request', input },
        'conversation.patch.response',
        5000,
      ),
    )
  }

  async confirmNativeInputURL(
    input: import('@pact/contracts').NativeInputRead,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'native-input.opened.request', input },
        'conversation.patch.response',
        5000,
      ),
    )
  }

  async retryConversationRun(input: ConversationRetryInput): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'conversation.retry.request', input },
        'conversation.patch.response',
        CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
      ),
    )
  }

  async rebuildNativeContext(
    input: NativeContextRebuildInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'native-context.rebuild.request', input },
        'conversation.patch.response',
        CONVERSATION_PREPARATION_IPC_TIMEOUT_MS,
      ),
    )
  }

  async saveCommentDraft(input: CommentDraftSaveInput): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'comment-draft.save.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async removeCommentDraft(input: CommentDraftRemoveInput): Promise<RpcResult<ConversationPatch>> {
    return ElectronUtilityProcessClient.toConversationPatchResult(
      await this.request(
        { type: 'comment-draft.remove.request', input },
        'conversation.patch.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  async resolveCommentSource(
    sessionId: string,
    commentId: string,
  ): Promise<RpcResult<CommentSourceResolution>> {
    const result = await this.request(
      { type: 'comment-source.resolve.request', sessionId, commentId },
      'comment-source.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'comment-source.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Comment response.' } }
  }

  async setConversationInterests(
    sessionIds: string[],
    timeoutMs = WORKSPACE_OPERATION_TIMEOUT_MS,
  ): Promise<RpcResult<{ ready: true }>> {
    const result = await this.request(
      { type: 'conversation.interests.request', input: { sessionIds } },
      'conversation.interests.response',
      Math.min(timeoutMs, WORKSPACE_OPERATION_TIMEOUT_MS),
    )
    return result.kind === 'response' && result.response.type === 'conversation.interests.response'
      ? result.response.result
      : {
          ok: false,
          error:
            result.kind === 'response'
              ? { code: 'INTERNAL', message: 'Unexpected interest acknowledgement.' }
              : result.error,
        }
  }

  async createSideChat(input: CreateSideChatInput): Promise<RpcResult<CreateSideChatReceipt>> {
    const result = await this.request(
      { type: 'side-chat.create.request', input },
      'side-chat.create.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind === 'unknown-delivery')
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'side-chat.create.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected side chat response.' } }
  }

  async readCreateSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<CreateSideChatReceipt | null>> {
    const result = await this.request(
      { type: 'side-chat.create-receipt.request', input },
      'side-chat.create-receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'side-chat.create-receipt.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected side chat receipt response.' },
        }
  }

  async listSideChats(input: ListSideChatsInput): Promise<RpcResult<ListSideChatsPage>> {
    const result = await this.request(
      { type: 'side-chat.list.request', input },
      'side-chat.list.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'side-chat.list.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected side chat list response.' } }
  }

  async discardEmptySideChat(
    input: DiscardEmptySideChatInput,
  ): Promise<RpcResult<DiscardEmptySideChatResult>> {
    const result = await this.request(
      { type: 'side-chat.discard-empty.request', input },
      'side-chat.discard-empty.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'side-chat.discard-empty.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected side chat discard response.' },
        }
  }

  async syncSideChatToMain(
    input: SideChatSyncMainInput,
    ownerKey?: string,
  ): Promise<RpcResult<SideChatSyncMainReceipt>> {
    const result = await this.request(
      {
        type: 'side-chat.sync-main.request',
        input,
        ...(ownerKey ? { ownerKey } : {}),
      },
      'side-chat.sync-main.response',
      CONVERSATION_SEND_TIMEOUT_MS,
    )
    if (result.kind === 'unknown-delivery')
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'side-chat.sync-main.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected side chat sync response.' } }
  }

  async readSyncSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): Promise<RpcResult<SideChatSyncMainReceipt | null>> {
    const result = await this.request(
      { type: 'side-chat.sync-main-receipt.request', input },
      'side-chat.sync-main-receipt.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'side-chat.sync-main-receipt.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected side chat sync receipt response.' },
        }
  }

  subscribeConversation(
    listener: (patch: ConversationPatch, progress: boolean) => void,
  ): () => void {
    this.conversationListeners.add(listener)
    return () => this.conversationListeners.delete(listener)
  }

  subscribeSessionNotifications(listener: (event: SessionNotificationEvent) => void): () => void {
    this.sessionNotificationListeners.add(listener)
    return () => this.sessionNotificationListeners.delete(listener)
  }

  async readProjectFile(input: ProjectFileReadInput): Promise<RpcResult<ProjectFile>> {
    return ElectronUtilityProcessClient.toProjectFileResult(
      await this.request(
        { type: 'project-file.read.request', input },
        'project-file.response',
        WORKSPACE_OPERATION_TIMEOUT_MS,
      ),
    )
  }

  private readonly workspaceMethods = createWorkspaceChangesClientMethods(
    (r, t, ms) => this.request(r, t, ms),
    (res) => ElectronUtilityProcessClient.toConversationPatchResult(res),
    WORKSPACE_UNDO_TIMEOUT_MS,
  )
  readWorkspaceChanges: WorkspaceChangesUtilityClientMethods['readWorkspaceChanges'] = (input) =>
    this.workspaceMethods.readWorkspaceChanges(input)
  readWorkspaceChangeFile: WorkspaceChangesUtilityClientMethods['readWorkspaceChangeFile'] = (i) =>
    this.workspaceMethods.readWorkspaceChangeFile(i)
  undoWorkspaceChanges: WorkspaceChangesUtilityClientMethods['undoWorkspaceChanges'] = (input) =>
    this.workspaceMethods.undoWorkspaceChanges(input)
  listSessionCheckpoints: NonNullable<
    WorkspaceChangesUtilityClientMethods['listSessionCheckpoints']
  > = (i) => this.workspaceMethods.listSessionCheckpoints(i)
  previewSessionCheckpointRestore: NonNullable<
    WorkspaceChangesUtilityClientMethods['previewSessionCheckpointRestore']
  > = (i) => this.workspaceMethods.previewSessionCheckpointRestore(i)
  restoreSessionCheckpoint: NonNullable<
    WorkspaceChangesUtilityClientMethods['restoreSessionCheckpoint']
  > = (i) => this.workspaceMethods.restoreSessionCheckpoint(i)
  restoreAndForkSessionCheckpoint: NonNullable<
    WorkspaceChangesUtilityClientMethods['restoreAndForkSessionCheckpoint']
  > = (i) => this.workspaceMethods.restoreAndForkSessionCheckpoint(i)
  readSessionDiff: NonNullable<WorkspaceChangesUtilityClientMethods['readSessionDiff']> = (i) =>
    this.workspaceMethods.readSessionDiff(i)
  readSessionDiffFile: NonNullable<WorkspaceChangesUtilityClientMethods['readSessionDiffFile']> = (
    i,
  ) => this.workspaceMethods.readSessionDiffFile(i)
  listProjectWorktrees: NonNullable<WorkspaceChangesUtilityClientMethods['listProjectWorktrees']> =
    (i) => this.workspaceMethods.listProjectWorktrees(i)
  bindSessionWorktree: NonNullable<WorkspaceChangesUtilityClientMethods['bindSessionWorktree']> = (
    i,
  ) => this.workspaceMethods.bindSessionWorktree(i)
  recreateSessionWorktree: NonNullable<
    WorkspaceChangesUtilityClientMethods['recreateSessionWorktree']
  > = (i) => this.workspaceMethods.recreateSessionWorktree(i)

  async listTerminals(input: TerminalListInput): Promise<RpcResult<TerminalListResult>> {
    const result = await this.request(
      { type: 'terminal.list.request', input },
      'terminal.list.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type !== 'terminal.list.response') {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Unexpected terminal list response.' },
      }
    }
    if (result.response.result.ok) {
      const listedIds = new Set(result.response.result.value.terminals.map((item) => item.id))
      for (const [existingId, existing] of this.trackedTerminals) {
        if (existing.projectId === input.projectId && !listedIds.has(existingId)) {
          this.trackedTerminals.delete(existingId)
        }
      }
      for (const terminal of result.response.result.value.terminals) {
        this.trackedTerminals.set(terminal.id, terminal)
      }
    }
    return result.response.result
  }

  async createTerminal(input: TerminalCreateInput): Promise<RpcResult<TerminalSummary>> {
    const result = await this.request(
      { type: 'terminal.create.request', input },
      'terminal.create.response',
      6_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type !== 'terminal.create.response') {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Unexpected terminal create response.' },
      }
    }
    if (result.response.result.ok) {
      const terminal = result.response.result.value
      this.trackedTerminals.set(terminal.id, terminal)
    }
    return result.response.result
  }

  async setTerminalVisibility(
    input: TerminalVisibilityInput,
  ): Promise<RpcResult<TerminalVisibilityResult>> {
    const result = await this.request(
      { type: 'terminal.visibility.request', input },
      'terminal.visibility.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'terminal.visibility.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected terminal visibility response.' },
        }
  }

  async releaseProjectTerminalViews(projectId: string): Promise<RpcResult<{ released: true }>> {
    const projectTerminals = [...this.trackedTerminals.values()].filter(
      (terminal) => terminal.projectId === projectId,
    )
    await Promise.all(
      projectTerminals.map((terminal) =>
        this.setTerminalVisibility({
          terminalId: terminal.id,
          visible: false,
          rendererRetained: false,
          backpressurePaused: false,
        }).catch(() => undefined),
      ),
    )
    return { ok: true, value: { released: true } }
  }

  async writeTerminal(input: TerminalWriteInput): Promise<RpcResult<TerminalWriteResult>> {
    const result = await this.request(
      { type: 'terminal.write.request', input },
      'terminal.write.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'terminal.write.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected terminal write response.' } }
  }

  async resizeTerminal(input: TerminalResizeInput): Promise<RpcResult<TerminalResizeResult>> {
    const result = await this.request(
      { type: 'terminal.resize.request', input },
      'terminal.resize.response',
      WORKSPACE_OPERATION_TIMEOUT_MS,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'terminal.resize.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected terminal resize response.' } }
  }

  async closeTerminal(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>> {
    const result = await this.request(
      { type: 'terminal.close.request', input },
      'terminal.close.response',
      6_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type !== 'terminal.close.response') {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Unexpected terminal close response.' },
      }
    }
    if (result.response.result.ok && result.response.result.value.closed) {
      this.trackedTerminals.delete(input.terminalId)
    }
    return result.response.result
  }

  async readTerminalSnapshot(
    input: TerminalSnapshotInput,
  ): Promise<RpcResult<TerminalSnapshotResult>> {
    const result = await this.request(
      { type: 'terminal.snapshot.request', input },
      'terminal.snapshot.response',
      15_000,
    )
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'terminal.snapshot.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected terminal snapshot response.' },
        }
  }

  subscribeTerminalOutput(listener: (event: TerminalOutputEvent) => void): () => void {
    this.terminalOutputListeners.add(listener)
    return () => this.terminalOutputListeners.delete(listener)
  }

  subscribeTerminalState(listener: (event: TerminalStateEvent) => void): () => void {
    this.terminalStateListeners.add(listener)
    return () => this.terminalStateListeners.delete(listener)
  }

  getTrackedTerminal(terminalId: string): TerminalSummary | undefined {
    return this.trackedTerminals.get(terminalId)
  }

  trackedOpenTerminalCount(): number {
    let count = 0
    for (const terminal of this.trackedTerminals.values()) {
      if (ElectronUtilityProcessClient.isBlockingTerminal(terminal)) count += 1
    }
    return count
  }

  private static isBlockingTerminal(terminal: TerminalSummary): boolean {
    return (
      terminal.state === 'starting' ||
      terminal.state === 'running' ||
      terminal.state === 'closing' ||
      terminal.state === 'unconfirmed' ||
      (terminal.state === 'exited' && terminal.hasActiveChild)
    )
  }

  shutdown(): Promise<
    RpcResult<{
      flushed: true
      unconfirmedTerminals?: number | undefined
    }>
  > {
    const target = this.child
    if (target)
      this.settleStartup(target, {
        ok: false,
        error: ElectronUtilityProcessClient.unavailable(
          'Pact background service is shutting down.',
        ),
      })
    if (this.shutdownTask) return this.shutdownTask
    const deadline = performance.now() + WORKSPACE_OPERATION_TIMEOUT_MS
    const flushDeadlineAt = Date.now() + WORKSPACE_OPERATION_TIMEOUT_MS - 1_000
    this.relayCrypto.dispose()
    const cryptoJoined = this.relayCrypto.settlement(deadline)
    this.shutdownTask = this.request(
      { type: 'runtime.shutdown.request', flushDeadlineAt },
      'runtime.shutdown.response',
      WORKSPACE_OPERATION_TIMEOUT_MS - 1_000,
    ).then(
      async (
        result,
      ): Promise<
        RpcResult<{
          flushed: true
          unconfirmedTerminals?: number | undefined
        }>
      > => {
        const acknowledged: RpcResult<{
          flushed: true
          unconfirmedTerminals?: number | undefined
        }> =
          result.kind !== 'response'
            ? { ok: false, error: result.error }
            : result.response.type === 'runtime.shutdown.response'
              ? result.response.result
              : {
                  ok: false,
                  error: { code: 'INTERNAL', message: 'Unexpected shutdown acknowledgement.' },
                }
        this.dispose()
        if (!(await cryptoJoined))
          return {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message: 'Couldn’t confirm that background tasks exited cleanly.',
            },
          }
        if (!(await this.agyStorageOperations.settlement(deadline)))
          return {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message: 'Couldn’t confirm that background tasks exited cleanly.',
            },
          }
        if (target && !(await this.waitForExit(target, deadline)))
          return {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message: 'Couldn’t confirm that background tasks exited cleanly.',
            },
          }
        return acknowledged
      },
    )
    return this.shutdownTask
  }

  async settlement(): Promise<void> {
    const target = this.child
    await Promise.all([
      this.relayCrypto.settlement(),
      this.directoryOperations.settlement(),
      this.agyStorageOperations.settlement().then(() => undefined),
      target
        ? new Promise<void>((resolve) => target.once('exit', () => resolve()))
        : Promise.resolve(),
    ])
  }

  isRunning(): boolean {
    return this.child !== undefined
  }

  private waitForExit(target: UtilityProcess, deadline: number): Promise<boolean> {
    if (this.child !== target) return Promise.resolve(true)
    return new Promise((resolve) => {
      const completed = (exited: boolean): void => {
        clearTimeout(timeout)
        target.removeListener('exit', exitedHandler)
        resolve(exited)
      }
      const exitedHandler = (): void => completed(true)
      const timeout = setTimeout(() => completed(false), Math.max(0, deadline - performance.now()))
      target.on('exit', exitedHandler)
    })
  }

  dispose(): void {
    this.relayCrypto.dispose()
    // Main's measurement lives through child shutdown and diagnostic-log close. Its fixed
    // counters survive late deliveries/restarts; disposing this client must not reset them.
    this.conversationListeners.clear()
    this.sessionNotificationListeners.clear()
    this.nativePresenceListeners.clear()
    this.nativeQuitRecentListeners.clear()
    this.terminalOutputListeners.clear()
    this.terminalStateListeners.clear()
    const target = this.child
    this.readyChild = undefined
    this.startupDeadline = undefined
    if (target)
      this.settleStartup(target, {
        ok: false,
        error: ElectronUtilityProcessClient.unavailable(
          'Pact background service is shutting down.',
        ),
      })
    for (const request of this.directoryRequests.values()) request.controller.abort()
    void this.directoryOperations.dispose().catch(() => undefined)
    void this.agyStorageOperations.dispose().catch(() => undefined)
    if (!target || this.terminatingChild === target) return
    this.terminatingChild = target
    this.failChildRequests(
      target,
      ElectronUtilityProcessClient.unavailable('Pact background service is shutting down.'),
    )
    try {
      target.kill()
    } catch {
      // A failed kill request does not release the child or its profile ownership.
    }
  }

  private static unavailable(message: string): AppError {
    return { code: 'RUNTIME_UNAVAILABLE', message }
  }

  private static timeoutError(): AppError {
    return { code: 'TIMEOUT', message: 'Pact background service request timed out.' }
  }

  private static requestFailure(request: InFlightRequest, error: AppError): UtilityTransportResult {
    return request.sent ? { kind: 'unknown-delivery', error } : { kind: 'not-sent', error }
  }

  private static toHealthResult(result: UtilityTransportResult): RpcResult<RuntimeHealth> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type !== 'runtime.health.response') {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Pact background service returned an unexpected status response.',
        },
      }
    }
    return { ok: true, value: result.response.health }
  }

  private static toRuntimePreparationResult(
    result: UtilityTransportResult,
  ): RpcResult<RuntimePreparation> {
    if (result.kind !== 'response')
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

  private static toDefaultSessionSettingsEditorStateResult(
    result: UtilityTransportResult,
  ): RpcResult<DefaultSessionSettingsEditorState> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'default-session-settings.get.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected settings response.' } }
  }

  private static toDefaultSessionSaveResult(
    result: UtilityTransportResult,
  ): RpcResult<DefaultSessionSettingsState> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'default-session-settings.save.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected save response.' } }
  }

  private static toProjectCatalogResult(
    result: UtilityTransportResult,
  ): RpcResult<ProjectCatalogState> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'project-catalog.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected project response.' } }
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

  private static toSessionCreationResult(
    result: UtilityTransportResult,
  ): RpcResult<DefaultSessionSettingsEditorState> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'session-creation.prepare.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session response.' } }
  }

  private static toSessionSettingsResult(
    result: UtilityTransportResult,
  ): RpcResult<SessionSettingsEditorState> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'session-settings.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session response.' } }
  }

  private static toSessionSettingsSaveResult(
    result: UtilityTransportResult,
  ): RpcResult<SessionSettingsSaveResult> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'session-settings.save.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Session response.' } }
  }

  private static toConversationPatchResult(
    result: UtilityTransportResult,
  ): RpcResult<ConversationPatch> {
    if (result.kind === 'unknown-delivery') {
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    }
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.patch.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Conversation Patch.' } }
  }

  private static toConversationPageResult(
    result: UtilityTransportResult,
  ): RpcResult<ConversationPage> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'conversation.page.response'
      ? result.response.result
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Unexpected Conversation page response.' },
        }
  }

  private static toProjectFileResult(result: UtilityTransportResult): RpcResult<ProjectFile> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    return result.response.type === 'project-file.response'
      ? result.response.result
      : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected Project file response.' } }
  }

  private finishRequest(requestId: string, result: UtilityTransportResult): void {
    const request = this.inFlightRequests.get(requestId)
    if (!request) return
    clearTimeout(request.timeout)
    const resultBody =
      result.kind === 'response' ? Reflect.get(result.response, 'result') : undefined
    const failed = result.kind !== 'response' || resultBody?.ok === false
    const candidateCode = result.kind !== 'response' ? result.error.code : resultBody?.error?.code
    this.diagnostics?.record({
      ...request.diagnostic,
      phase:
        result.kind === 'unknown-delivery' ? 'unknown_delivery' : failed ? 'failed' : 'completed',
      level: failed ? 'warn' : request.diagnostic.level,
      durationMs: Date.now() - request.startedAt,
      ...(candidateCode ? { code: candidateCode } : {}),
    })
    this.inFlightRequests.delete(requestId)
    request.resolve(result)
  }

  private failChildRequests(target: UtilityProcess, error: AppError): void {
    for (const [requestId, request] of this.inFlightRequests) {
      if (request.child !== target) continue
      this.finishRequest(requestId, ElectronUtilityProcessClient.requestFailure(request, error))
    }
  }

  private receiveResponse(source: UtilityProcess, message: unknown): void {
    if (
      this.relayCrypto.receive(
        source,
        message,
        () => source === this.child && !this.terminatingChild,
      )
    )
      return
    if (
      this.agyStorageOperations.receive(
        source,
        message,
        () => source === this.child && !this.terminatingChild,
      )
    )
      return
    let diagnosticAccepted = false
    if (this.traffic) {
      const diagnostic = diagnosticPacketSchema.safeParse(message)
      if (diagnostic.success) {
        this.traffic.record('utility-main.control', 'control', message)
        diagnosticAccepted = true
      }
    }
    if (this.diagnostics?.acceptUtility(source, message)) return
    const directory = directoryFileOperationMessageSchema.safeParse(message)
    if (directory.success) {
      this.traffic?.record('utility-main.control', 'business', message)
      if (source !== this.child) return
      if (directory.data.type === 'workspace.directory.cancel') {
        const pending = this.directoryRequests.get(directory.data.requestId)
        if (pending?.child === source) pending.controller.abort()
      } else if (directory.data.type === 'workspace.directory.request') {
        const { requestId, input } = directory.data
        if (this.directoryRequests.has(requestId)) return
        if (this.directoryRequests.size >= DIRECTORY_REQUEST_LIMIT) {
          try {
            const packet = directoryFileOperationMessageSchema.parse({
              type: 'workspace.directory.response',
              requestId,
              result: {
                ok: false,
                code: 'TOO_LARGE',
                message: 'The directory request capacity is full.',
              },
            })
            source.postMessage(packet)
            this.traffic?.record('main-utility.control', 'business', packet)
          } catch {
            this.traffic?.invalidate('transport_error')
            /* The requesting core has exited. */
          }
          return
        }
        const controller = new AbortController()
        const pending = { child: source, controller }
        this.directoryRequests.set(requestId, pending)
        void this.directoryOperations
          .execute(input, controller.signal)
          .then((result) => {
            if (this.child === source) {
              try {
                const packet = directoryFileOperationMessageSchema.parse({
                  type: 'workspace.directory.response',
                  requestId,
                  result,
                })
                source.postMessage(packet)
                this.traffic?.record('main-utility.control', 'business', packet)
              } catch {
                this.traffic?.invalidate('transport_error')
                /* A departed core cannot receive a result; its request is never forwarded to a replacement. */
              }
            }
            return undefined
          })
          .finally(() => {
            if (this.directoryRequests.get(requestId) === pending)
              this.directoryRequests.delete(requestId)
          })
      }
      return
    }
    const event = utilityEventSchema.safeParse(message)
    if (event.success) {
      this.traffic?.record(
        'utility-main.event',
        event.data.type === 'runtime.startup-failed.event' ||
          event.data.type === 'runtime.ready.event'
          ? 'control'
          : 'business',
        message,
      )
      if (this.child !== source) return
      if (event.data.type === 'runtime.startup-failed.event') {
        if (this.startupFailure) return
        this.startupFailure = event.data
        const error = this.startupFailureError()!
        this.settleStartup(source, { ok: false, error })
        for (const [requestId, request] of this.inFlightRequests) {
          if (request.child !== source) continue
          this.finishRequest(
            requestId,
            event.data.stage === 'persistence'
              ? { kind: 'not-sent', error }
              : ElectronUtilityProcessClient.requestFailure(request, error),
          )
        }
        try {
          const packet = runtimeStartupFailureAckSchema.parse({
            type: 'runtime.startup-failed.ack',
            failureId: event.data.failureId,
          })
          source.postMessage(packet)
          this.traffic?.record('main-utility.control', 'control', packet)
        } catch {
          this.traffic?.invalidate('transport_error')
          /* The retained failure remains available even when the failed child has exited. */
        }
        try {
          this.startupFailureCallback?.(event.data)
        } catch {
          this.diagnostics?.record({
            operation: 'utility',
            phase: 'failed',
            level: 'error',
            code: 'STARTUP_FAILURE_DISPLAY_FAILED',
          })
        }
        return
      }
      if (event.data.type === 'runtime.ready.event') {
        if (this.shutdownTask || this.terminatingChild) return
        this.readyChild = source
        this.startupDeadline = undefined
        this.settleStartup(source, { ok: true, value: { ready: true } })
      }
      if (event.data.type === 'native-presence.quit-recent.event') {
        for (const listener of this.nativeQuitRecentListeners)
          listener(event.data.version, event.data.sessions)
      }
      if (event.data.type === 'native-presence.changed.event') {
        for (const listener of this.nativePresenceListeners) listener(event.data.version)
      }
      if (event.data.type === 'scheduling.changed.event') {
        for (const listener of this.schedulingListeners) listener()
      }
      if (event.data.type === 'conversation.patch.event') {
        for (const listener of this.conversationListeners)
          listener(event.data.patch, event.data.progress)
      }
      if (event.data.type === 'session.notification.event') {
        for (const listener of this.sessionNotificationListeners) listener(event.data.event)
      }
      if (event.data.type === 'terminal.output.event') {
        for (const listener of this.terminalOutputListeners) listener(event.data.event)
      }
      if (event.data.type === 'terminal.state.event') {
        const stateEvent = event.data.event
        if (stateEvent.kind === 'removed') {
          this.trackedTerminals.delete(stateEvent.terminalId)
        } else {
          this.trackedTerminals.set(stateEvent.terminal.id, stateEvent.terminal)
        }
        for (const listener of this.terminalStateListeners) listener(stateEvent)
      }
      return
    }
    const parsed = utilityResponseSchema.safeParse(message)
    if (!parsed.success) {
      if (!diagnosticAccepted) this.traffic?.invalidate('unvalidated_message')
      return
    }
    this.traffic?.record(
      'utility-main.reply',
      parsed.data.type === 'runtime.health.response' ||
        parsed.data.type === 'runtime.shutdown.response'
        ? 'control'
        : 'business',
      message,
    )
    if (this.child !== source) return

    const navigationRead = this.navigationRead
    if (
      navigationRead?.child === source &&
      ((navigationRead.id === parsed.data.requestId && navigationRead.type === parsed.data.type) ||
        (navigationRead.barrierIds.includes(parsed.data.requestId) &&
          parsed.data.type === 'runtime.health.response'))
    )
      this.navigationRead = undefined

    const request = this.inFlightRequests.get(parsed.data.requestId)
    if (!request || request.child !== source || request.expectedResponseType !== parsed.data.type)
      return
    this.finishRequest(parsed.data.requestId, { kind: 'response', response: parsed.data })
  }

  private startupFailureError(): AppError | undefined {
    if (!this.startupFailure) return undefined
    return {
      code: this.startupFailure.code,
      message: `Pact stopped opening its data: ${this.startupFailure.reason}. Existing data and recovery files are preserved.`,
    }
  }

  private requestDiagnostic(
    payload: UtilityRequestPayload,
    operationId: string,
  ): import('@pact/contracts').DiagnosticEvent {
    const type = payload.type
    const operation =
      type === 'conversation.send.request'
        ? 'send'
        : type === 'conversation.stop.request'
          ? 'stop'
          : type === 'conversation.retry.request'
            ? 'native_check'
            : type === 'session.fork.request'
              ? 'fork'
              : type.includes('rebuild')
                ? 'native_rebuild'
                : type.includes('undo')
                  ? 'undo'
                  : type.includes('runtime-preparation')
                    ? 'readiness'
                    : 'ipc'
    const input = 'input' in payload ? payload.input : undefined
    const sessionId =
      input && typeof input === 'object'
        ? Reflect.get(input, 'sessionId')
        : 'sessionId' in payload
          ? payload.sessionId
          : undefined
    const runId = input && typeof input === 'object' ? Reflect.get(input, 'runId') : undefined
    return {
      operation,
      operationId,
      requestType: type,
      phase: 'started',
      scope: 'request',
      level: operation === 'ipc' ? 'debug' : 'info',
      ...(diagnosticUuid(sessionId) ? { sessionId } : {}),
      ...(diagnosticUuid(runId) ? { runId } : {}),
    }
  }

  private cancelDirectoryRequests(source: UtilityProcess): void {
    for (const request of this.directoryRequests.values())
      if (request.child === source) request.controller.abort()
  }
}

export function createUtilityProcessClient(): UtilityProcessClient {
  return new ElectronUtilityProcessClient()
}
