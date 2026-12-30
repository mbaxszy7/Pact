import { contextBridge, ipcRenderer } from 'electron'

import type { DesktopBridge } from '@pact/contracts'

import {
  IPC_CHANNELS,
  SIDE_CHAT_SYNC_INLINE_BYTES,
  CONVERSATION_INPUT_PART_CHARS,
} from '@pact/contracts/channels'
import { utf8ByteLength } from '@pact/contracts/utf8'
import {
  isIpcTraffic,
  hasLogicalIpcFixtureNonce,
  LogicalIpcTrafficCollector,
  logicalIpcTrafficSnapshot,
} from '@pact/shared/logical-ipc-traffic'

import * as guards from './event-guards'
import { record } from './guards'
import { scrollDiagnostic } from './scroll-diagnostic'
import { PreloadTerminalPortClient } from './terminal-port-client'

if (!process.contextIsolated) {
  throw new Error('Pact requires context isolation')
}

function observationEpoch(): string | null {
  try {
    return globalThis.crypto?.randomUUID?.() ?? null
  } catch {
    return null
  }
}
const traffic =
  hasLogicalIpcFixtureNonce(process.env) && process.env.PACT_E2E_ROOT
    ? new LogicalIpcTrafficCollector('renderer-bridge', observationEpoch())
    : undefined
const monacoTraffic = traffic
  ? new LogicalIpcTrafficCollector('renderer-monaco', observationEpoch())
  : undefined
const terminalPortTraffic = traffic
  ? new LogicalIpcTrafficCollector('renderer-terminal-port', observationEpoch())
  : undefined
const controlChannels = new Set<string>([
  IPC_CHANNELS.runtimeHealth,
  IPC_CHANNELS.appInfo,
  IPC_CHANNELS.diagnosticStatus,
  IPC_CHANNELS.localTelemetryStatus,
  IPC_CHANNELS.localTelemetryGetState,
  IPC_CHANNELS.localTelemetryPrepareCapture,
  IPC_CHANNELS.localTelemetryTriggerCapture,
  IPC_CHANNELS.localTelemetryOpenFolder,
])
const eventCleanup: (() => void)[] = []

// ContextBridge has already copied/frozen these named API arguments into the isolated world.
// Replies are observed after Electron's actual structured-clone receive. Routing channel/native
// event metadata are not application DTO bytes; the invoke argument list is one logical array.
const invoke: typeof ipcRenderer.invoke = (channel, ...args) => {
  if (!traffic) return ipcRenderer.invoke(channel, ...args)
  const lane = controlChannels.has(channel) ? 'control' : 'business'
  let pending: ReturnType<typeof ipcRenderer.invoke>
  try {
    pending = ipcRenderer.invoke(channel, ...args)
    traffic.record('renderer-main.invoke', lane, args)
  } catch (error) {
    traffic.invalidate('transport_error')
    throw error
  }
  // Settlement callbacks capture only metadata, not the request arguments during an RPC wait.
  return pending.then(
    (result) => {
      traffic.record('main-renderer.reply', lane, result)
      return result
    },
    (error: unknown) => {
      traffic.invalidate('transport_error')
      throw error
    },
  )
}

function eventSubscription<T>(
  channel: string,
  valid: (value: unknown) => value is T,
  lane: 'business' | 'control',
  lazyObserve = false,
  project?: (value: T) => T,
): (listener: (input: T) => void) => () => void {
  let observeInstalled = false
  const installObserver = (): void => {
    if (!traffic || observeInstalled) return
    observeInstalled = true
    // Fixed observation taps own no consumer registry. Actual business
    // registrations keep Electron's duplicate and dispatch-snapshot semantics.
    const observe = (_event: Electron.IpcRendererEvent, raw: unknown): void => {
      try {
        if (valid(raw)) traffic.record('main-renderer.event', lane, raw)
        else traffic.invalidate('unvalidated_message')
      } catch {
        traffic.invalidate('unvalidated_message')
      }
    }
    ipcRenderer.on(channel, observe)
    eventCleanup.push(() => ipcRenderer.removeListener(channel, observe))
  }
  if (!lazyObserve) {
    installObserver()
  }
  return (listener) => {
    installObserver()
    const handle = (_event: Electron.IpcRendererEvent, raw: unknown): void => {
      if (valid(raw)) listener(project ? project(raw) : raw)
    }
    ipcRenderer.on(channel, handle)
    return () => ipcRenderer.removeListener(channel, handle)
  }
}

const onComposerEditCommand: NonNullable<DesktopBridge['onComposerEditCommand']> =
  eventSubscription(IPC_CHANNELS.composerEditCommand, guards.composerEditCommand, 'business')
const onDiagnosticStatusChanged: NonNullable<DesktopBridge['onDiagnosticStatusChanged']> =
  eventSubscription(IPC_CHANNELS.diagnosticChanged, guards.diagnosticStatus, 'control')
const onConversationChanged: NonNullable<DesktopBridge['onConversationChanged']> =
  eventSubscription(IPC_CHANNELS.conversationChanged, guards.conversationPatch, 'business')
const onUpdateStateChanged: NonNullable<DesktopBridge['onUpdateStateChanged']> = eventSubscription(
  IPC_CHANNELS.updatesChanged,
  guards.updateState,
  'business',
)
const onAppearanceSettingsChanged: NonNullable<DesktopBridge['onAppearanceSettingsChanged']> =
  eventSubscription(
    IPC_CHANNELS.appearanceChanged,
    guards.appearanceSnapshot,
    'business',
    false,
    guards.projectAppearance,
  )
const onLocaleChanged: NonNullable<DesktopBridge['onLocaleChanged']> = eventSubscription(
  IPC_CHANNELS.localeChanged,
  guards.localeSnapshot,
  'business',
)
const onRemoteControlChanged: NonNullable<DesktopBridge['onRemoteControlChanged']> =
  eventSubscription(IPC_CHANNELS.remoteControlChanged, guards.remoteControlStatus, 'business')
const onRemoteHostCatalogChanged: NonNullable<DesktopBridge['onRemoteHostCatalogChanged']> =
  eventSubscription(
    IPC_CHANNELS.remoteHostCatalogChanged,
    guards.remoteHostCatalogEvent,
    'business',
  )

if (traffic) {
  const add: unknown = Reflect.get(globalThis, 'addEventListener')
  if (typeof add === 'function')
    Reflect.apply(add, globalThis, [
      'unload',
      () => {
        for (const cleanup of eventCleanup) cleanup()
        eventCleanup.length = 0
        traffic.dispose()
        monacoTraffic?.dispose()
        terminalPortTraffic?.dispose()
      },
      { once: true },
    ])
  else traffic.invalidate('cleanup_unavailable')
}

const onNativePresenceChanged: NonNullable<DesktopBridge['onNativePresenceChanged']> =
  eventSubscription(IPC_CHANNELS.nativePresenceChanged, guards.nativePresenceVersion, 'business')

const onNativeNavigationChanged: NonNullable<DesktopBridge['onNativeNavigationChanged']> =
  eventSubscription(IPC_CHANNELS.nativeNavigationChanged, guards.nativeNavigationIntent, 'business')

const onNativeQuitStateChanged: NonNullable<DesktopBridge['onNativeQuitStateChanged']> =
  eventSubscription(IPC_CHANNELS.nativeQuitChanged, guards.nativeQuitState, 'business')

const onSessionReminderChanged: NonNullable<DesktopBridge['onSessionReminderChanged']> =
  eventSubscription(IPC_CHANNELS.sessionReminderChanged, guards.sessionReminderState, 'business')

const onSessionCatalogChanged: NonNullable<DesktopBridge['onSessionCatalogChanged']> =
  eventSubscription(IPC_CHANNELS.sessionCatalogChanged, guards.sessionCatalogPushEvent, 'business')

const onRuntimePreparationInvalidated: NonNullable<
  DesktopBridge['onRuntimePreparationInvalidated']
> = eventSubscription(
  IPC_CHANNELS.runtimePreparationInvalidated,
  guards.runtimePreparationInvalidatedEvent,
  'business',
)

const onLocalTelemetryCapturePrompt: NonNullable<
  NonNullable<DesktopBridge['localTelemetry']>['onCapturePrompt']
> = eventSubscription(
  IPC_CHANNELS.localTelemetryCapturePrompt,
  guards.localTelemetryCapturePrompt,
  'control',
  true,
)

const onLocalTelemetryAnalysisEvent: NonNullable<
  NonNullable<DesktopBridge['localTelemetry']>['onAnalysisEvent']
> = eventSubscription(
  IPC_CHANNELS.localTelemetryAnalysisEvent,
  guards.localTelemetryAnalysisEvent,
  'control',
  true,
)

const terminalPortClient = new PreloadTerminalPortClient({
  ipcRenderer,
  invoke,
  bridgeTraffic: traffic,
  portTraffic: terminalPortTraffic,
})
eventCleanup.push(() => terminalPortClient.dispose())

const onTerminalOutput: DesktopBridge['onTerminalOutput'] = (listener) =>
  terminalPortClient.onTerminalOutput(listener)

const onTerminalStateRaw: NonNullable<DesktopBridge['onTerminalState']> = eventSubscription(
  IPC_CHANNELS.terminalState,
  guards.terminalStateEvent,
  'business',
)
const onTerminalState: DesktopBridge['onTerminalState'] = (listener) =>
  onTerminalStateRaw((event) => {
    if (event.kind === 'removed') {
      terminalPortClient.closePortsForTerminal(event.terminalId)
    }
    listener(event)
  })

function readInitialLocale(): DesktopBridge['initialLocale'] {
  for (const arg of process.argv) {
    if (arg === '--pact-initial-locale=zh-Hans') return 'zh-Hans'
    if (arg === '--pact-initial-locale=en') return 'en'
  }
  return undefined
}

const bridge: DesktopBridge = {
  getUpdateState: () => invoke(IPC_CHANNELS.updatesGet),
  checkForUpdates: () => invoke(IPC_CHANNELS.updatesCheck),
  setUpdatePreferences: (input) => invoke(IPC_CHANNELS.updatesPreferences, input),
  claimUpdateNotice: (input) => invoke(IPC_CHANNELS.updatesClaimNotice, input),
  onUpdateStateChanged,
  resolveNativeSession: (input) => invoke(IPC_CHANNELS.nativeSessionResolve, input),
  recordNativeSessionOpened: (input) => invoke(IPC_CHANNELS.nativeSessionOpened, input),
  readNativeAttention: (input) => invoke(IPC_CHANNELS.nativeAttentionRead, input),
  onNativePresenceChanged,
  getNativeNavigation: () => invoke(IPC_CHANNELS.nativeNavigationGet),
  acknowledgeNativeNavigation: (input) => invoke(IPC_CHANNELS.nativeNavigationAck, input),
  onNativeNavigationChanged,
  getNativeQuitState: () => invoke(IPC_CHANNELS.nativeQuitGet),
  respondNativeQuit: (input) => invoke(IPC_CHANNELS.nativeQuitRespond, input),
  onNativeQuitStateChanged,
  onSessionReminderChanged,
  onSessionCatalogChanged,
  viewSessionReminder: (input) => invoke(IPC_CHANNELS.sessionReminderView, input),
  dismissSessionReminder: (input) => invoke(IPC_CHANNELS.sessionReminderDismiss, input),
  prepareWorkspaceArchive: (input) => invoke(IPC_CHANNELS.workspaceArchivePrepare, input),
  readWorkspaceArchive: (input) => invoke(IPC_CHANNELS.workspaceArchiveRead, input),
  cancelWorkspaceArchive: (input) => invoke(IPC_CHANNELS.workspaceArchiveCancel, input),
  ...(monacoTraffic
    ? {
        observeMonacoWorkerTraffic: (
          input: import('@pact/contracts').MonacoIpcObservation,
        ): void => {
          if (!guards.monacoObservation(input)) {
            monacoTraffic.invalidate('unvalidated_message')
            return
          }
          if (input.type === 'message')
            monacoTraffic.recordMeasurement(input.category, 'business', input.measurement)
          else if (input.type === 'created') {
            monacoTraffic.beginTransport()
            monacoTraffic.invalidate('cleanup_unavailable') // No Browser API acknowledges physical Worker settlement.
          } else if (input.type === 'transport-error') monacoTraffic.invalidate('transport_error')
          else monacoTraffic.invalidate('cleanup_unavailable') // Browser terminate() has no physical settlement receipt.
        },
      }
    : {}),
  setComposerEditingState: (input) => invoke(IPC_CHANNELS.composerEditingState, input),
  settleComposerEdit: (input) => invoke(IPC_CHANNELS.composerEditReceipt, input),
  onComposerEditCommand,
  getDiagnosticStatus: () => invoke(IPC_CHANNELS.diagnosticStatus),
  reportRendererFault: (fault) => {
    if (fault !== 'view' && fault !== 'error' && fault !== 'rejection') return
    try {
      ipcRenderer.send(IPC_CHANNELS.rendererFault, fault)
      traffic?.record('renderer-main.send', 'control', [fault])
    } catch {
      traffic?.invalidate('transport_error')
      // Fault diagnostics are best effort and must not create another Renderer error.
    }
  },
  reportTranscriptScrollDiagnostic: (input) => {
    try {
      if (!scrollDiagnostic(input)) return
    } catch {
      return
    }
    try {
      ipcRenderer.send(IPC_CHANNELS.transcriptScrollDiagnostic, input)
      traffic?.record('renderer-main.send', 'control', [input])
    } catch {
      traffic?.invalidate('transport_error')
      // Scroll diagnostics are best effort and must never disrupt Renderer scrolling.
    }
  },
  onDiagnosticStatusChanged,
  forkSession: (input) => invoke(IPC_CHANNELS.sessionFork, input),
  readNativeInput: (input) => invoke(IPC_CHANNELS.nativeInputRead, input),
  respondNativeInput: (input) => invoke(IPC_CHANNELS.nativeInputRespond, input),
  openNativeInputURL: (input) => invoke(IPC_CHANNELS.nativeInputOpen, input),
  respondNativePermission: (input) => invoke(IPC_CHANNELS.nativePermissionRespond, input),
  getAppInfo: () => invoke(IPC_CHANNELS.appInfo),
  getRuntimeHealth: async () => {
    const raw: Awaited<ReturnType<DesktopBridge['getRuntimeHealth']>> = await invoke(
      IPC_CHANNELS.runtimeHealth,
    )
    if (!traffic) return raw
    if (record(raw) && typeof raw.ok === 'boolean' && !raw.ok && record(raw.error)) return raw
    if (
      !record(raw) ||
      typeof raw.ok !== 'boolean' ||
      !raw.ok ||
      !record(raw.value) ||
      raw.value.status !== 'ready' ||
      raw.value.database !== 'ready' ||
      !Number.isSafeInteger(raw.value.pid) ||
      raw.value.pid <= 0 ||
      typeof raw.value.checkedAt !== 'string' ||
      (raw.value.ipcTraffic !== undefined && !isIpcTraffic(raw.value.ipcTraffic))
    ) {
      traffic.invalidate('unvalidated_message')
      return raw
    }
    const observation = raw.value.ipcTraffic
    if (!observation) return raw
    return {
      ...raw,
      value: {
        ...raw.value,
        ipcTraffic: logicalIpcTrafficSnapshot(traffic.snapshot(), [
          ...observation.owners.filter(
            (owner) =>
              owner.owner !== 'renderer-bridge' &&
              owner.owner !== 'renderer-monaco' &&
              owner.owner !== 'renderer-terminal-port',
          ),
          ...(monacoTraffic ? [monacoTraffic.snapshot()] : []),
          ...(terminalPortTraffic ? [terminalPortTraffic.snapshot()] : []),
        ]),
      },
    }
  },
  getRuntimePreparation: (input) =>
    input === undefined
      ? invoke(IPC_CHANNELS.runtimePreparationGet)
      : invoke(IPC_CHANNELS.runtimePreparationGet, input),
  onRuntimePreparationInvalidated,
  chooseRuntimeExecutable: (agentId) => invoke(IPC_CHANNELS.runtimeExecutableChoose, agentId),
  setRuntimeAgentEnabled: (input) => invoke(IPC_CHANNELS.runtimeAgentEnabledSet, input),
  resetRuntimeExecutablePath: (input) => invoke(IPC_CHANNELS.runtimeExecutableReset, input),
  getDefaultSessionSettingsEditorState: (requestedAgents) =>
    requestedAgents !== undefined
      ? invoke(IPC_CHANNELS.defaultSessionSettingsGet, requestedAgents)
      : invoke(IPC_CHANNELS.defaultSessionSettingsGet),
  saveDefaultSessionSettings: (input) => invoke(IPC_CHANNELS.defaultSessionSettingsSave, input),
  getProjectCatalog: () => invoke(IPC_CHANNELS.projectCatalogGet),
  readProjectContext: (input) => invoke(IPC_CHANNELS.projectContextRead, input),
  openProjectDirectory: (input) => invoke(IPC_CHANNELS.projectDirectoryOpen, input),
  chooseAndAddProject: () => invoke(IPC_CHANNELS.projectCatalogChooseAndAdd),
  archiveProject: (projectId, operationId, targetHostKey) =>
    targetHostKey !== undefined
      ? invoke(IPC_CHANNELS.projectCatalogArchive, projectId, operationId, targetHostKey)
      : invoke(IPC_CHANNELS.projectCatalogArchive, projectId, operationId),
  restoreProject: (projectId, targetHostKey) =>
    targetHostKey !== undefined
      ? invoke(IPC_CHANNELS.projectCatalogRestore, projectId, targetHostKey)
      : invoke(IPC_CHANNELS.projectCatalogRestore, projectId),
  renameProject: (input) => invoke(IPC_CHANNELS.projectCatalogRename, input),
  getSessionCatalog: (projectId, cursor) =>
    invoke(IPC_CHANNELS.sessionCatalogGet, projectId, cursor),
  getSessionPage: (input) => invoke(IPC_CHANNELS.sessionPageGet, input),
  getSessionGroups: (input) => invoke(IPC_CHANNELS.sessionGroupsGet, input),
  getSessionGroup: (input) => invoke(IPC_CHANNELS.sessionGroupGet, input),
  getSessionMembership: (input) => invoke(IPC_CHANNELS.sessionMembershipGet, input),
  locateSessionNavigation: (input) => invoke(IPC_CHANNELS.sessionNavigationLocate, input),
  recoverSessionOrganization: () => invoke(IPC_CHANNELS.sessionOrganizationRecover),
  getSessionCreationState: (input) => invoke(IPC_CHANNELS.sessionCreationState, input),
  createSessionGroup: (input) => invoke(IPC_CHANNELS.sessionGroupCreate, input),
  updateSessionGroup: (input) => invoke(IPC_CHANNELS.sessionGroupUpdate, input),
  moveSessionGroup: (input) => invoke(IPC_CHANNELS.sessionGroupMove, input),
  dissolveSessionGroup: (input) => invoke(IPC_CHANNELS.sessionGroupDissolve, input),
  setSessionGroup: (input) => invoke(IPC_CHANNELS.sessionGroupSet, input),
  prepareSessionCreation: (projectId, requestedAgents, targetHostKey) =>
    targetHostKey !== undefined
      ? invoke(IPC_CHANNELS.sessionCreationPrepare, projectId, requestedAgents, targetHostKey)
      : requestedAgents !== undefined
        ? invoke(IPC_CHANNELS.sessionCreationPrepare, projectId, requestedAgents)
        : invoke(IPC_CHANNELS.sessionCreationPrepare, projectId),
  createSession: (input) => invoke(IPC_CHANNELS.sessionCreate, input),
  renameSession: (input) => invoke(IPC_CHANNELS.sessionRename, input),
  markSessionRead: (input) => invoke(IPC_CHANNELS.sessionMarkRead, input),
  archiveSession: (sessionId, operationId, worktreeDisposition, targetHostKey) =>
    targetHostKey !== undefined
      ? invoke(
          IPC_CHANNELS.sessionArchive,
          sessionId,
          operationId,
          worktreeDisposition,
          targetHostKey,
        )
      : worktreeDisposition !== undefined
        ? invoke(IPC_CHANNELS.sessionArchive, sessionId, operationId, worktreeDisposition)
        : invoke(IPC_CHANNELS.sessionArchive, sessionId, operationId),
  restoreSession: (sessionId, targetHostKey, searchCheckout) =>
    searchCheckout
      ? invoke(IPC_CHANNELS.sessionRestore, sessionId, targetHostKey, searchCheckout)
      : targetHostKey !== undefined
        ? invoke(IPC_CHANNELS.sessionRestore, sessionId, targetHostKey)
        : invoke(IPC_CHANNELS.sessionRestore, sessionId),
  prepareDeleteSession: (input) => invoke(IPC_CHANNELS.sessionDeletePrepare, input),
  confirmDeleteSession: (input) => invoke(IPC_CHANNELS.sessionDeleteConfirm, input),
  listProjectWorktrees: (input) => invoke(IPC_CHANNELS.projectWorktreesList, input),
  inspectMainForWorktreePromotion: (input) =>
    invoke(IPC_CHANNELS.sessionWorktreeInspectMain, input),
  inspectWorktreeForExit: (input) => invoke(IPC_CHANNELS.sessionWorktreeInspectExit, input),
  bindSessionWorktree: (input) => invoke(IPC_CHANNELS.sessionWorktreeBind, input),
  recreateSessionWorktree: (input) => invoke(IPC_CHANNELS.sessionWorktreeRecreate, input),
  inspectWorktreeDelivery: (input) => invoke(IPC_CHANNELS.worktreeDeliveryInspect, input),
  commitWorktree: (input) => invoke(IPC_CHANNELS.worktreeDeliveryCommit, input),
  squashMergeWorktree: (input) => invoke(IPC_CHANNELS.worktreeDeliverySquashMerge, input),
  undoWorktreeMerge: (input) => invoke(IPC_CHANNELS.worktreeDeliveryUndoMerge, input),
  setSessionSidebarHidden: (input) => invoke(IPC_CHANNELS.sessionSidebarHiddenSet, input),
  setSessionPinned: (input) => invoke(IPC_CHANNELS.sessionPinSet, input),
  getProjectSessionDefaultsEditorState: (input) =>
    invoke(IPC_CHANNELS.projectSessionDefaultsGet, input),
  saveProjectSessionDefaults: (input) => invoke(IPC_CHANNELS.projectSessionDefaultsSave, input),
  resetProjectSessionDefaults: (input) => invoke(IPC_CHANNELS.projectSessionDefaultsReset, input),
  getSessionSettings: (sessionId, requestedAgents) =>
    requestedAgents !== undefined
      ? invoke(IPC_CHANNELS.sessionSettingsGet, sessionId, requestedAgents)
      : invoke(IPC_CHANNELS.sessionSettingsGet, sessionId),
  saveSessionSettings: (input) => invoke(IPC_CHANNELS.sessionSettingsSave, input),
  saveSessionPermission: (input) => invoke(IPC_CHANNELS.sessionPermissionSave, input),
  saveSessionSpeed: (input) => invoke(IPC_CHANNELS.sessionSpeedSave, input),
  saveSessionLeadModel: (input) => invoke(IPC_CHANNELS.sessionLeadModelSave, input),
  cancelSkillCatalog: (sessionId) => invoke(IPC_CHANNELS.skillCatalogCancel, sessionId),
  listUniversalSkills: (input) => invoke(IPC_CHANNELS.universalSkillsList, input),
  readUniversalSkillPreview: (input) => invoke(IPC_CHANNELS.universalSkillPreviewRead, input),
  setUniversalSkillEnabled: (input) => invoke(IPC_CHANNELS.universalSkillSetEnabled, input),
  approveUniversalSkill: (input) => invoke(IPC_CHANNELS.universalSkillApprove, input),
  readSkillChangeProposal: (input) => invoke(IPC_CHANNELS.universalSkillProposalRead, input),
  resolveSkillChangeProposal: (input) => invoke(IPC_CHANNELS.universalSkillProposalResolve, input),
  deleteUniversalSkill: (input) => invoke(IPC_CHANNELS.universalSkillDelete, input),
  createBlankUniversalSkill: (input) => invoke(IPC_CHANNELS.universalSkillCreateBlank, input),
  inspectRemoteSkillUrl: (input) => invoke(IPC_CHANNELS.universalSkillImportInspectRemote, input),
  pickAndInspectLocalSkillDirectory: (input) =>
    invoke(IPC_CHANNELS.universalSkillImportPickLocal, input),
  readSkillImportReviewFile: (input) => invoke(IPC_CHANNELS.universalSkillImportReadFile, input),
  installReviewedSkill: (input) => invoke(IPC_CHANNELS.universalSkillImportInstall, input),
  discardSkillImportReview: (input) => invoke(IPC_CHANNELS.universalSkillImportDiscard, input),
  openGlobalSkillsFolder: () => invoke(IPC_CHANNELS.globalSkillsFolderOpen),
  readSkillCatalog: (input) => invoke(IPC_CHANNELS.skillCatalogRead, input),
  readSkillDocument: (input) => invoke(IPC_CHANNELS.skillDocumentRead, input),
  cancelSkillDocument: (requestId) => invoke(IPC_CHANNELS.skillDocumentCancel, requestId),
  actOnCollaboration: (input) => invoke(IPC_CHANNELS.collaborationAction, input),
  respondRoleDelegation: (input) => invoke(IPC_CHANNELS.delegationRespond, input),
  revokeDelegationPolicy: (input) => invoke(IPC_CHANNELS.delegationPolicyRevoke, input),
  resolveLeadHandoffProposal: (input) => invoke(IPC_CHANNELS.conversationResolveLeadHandoff, input),
  getConversation: (input) => invoke(IPC_CHANNELS.conversationGet, input),
  setConversationInterest: (sessionId, generation) =>
    invoke(
      IPC_CHANNELS.conversationInterest,
      typeof sessionId === 'string' || sessionId === null
        ? { sessionId, generation }
        : { sessionIds: [...sessionId], generation },
    ),
  createSideChat: (input) => invoke(IPC_CHANNELS.sideChatCreate, input),
  readCreateSideChatReceipt: (input) => invoke(IPC_CHANNELS.sideChatCreateReceipt, input),
  listSideChats: (input) => invoke(IPC_CHANNELS.sideChatList, input),
  discardEmptySideChat: (input) => invoke(IPC_CHANNELS.sideChatDiscardEmpty, input),
  syncSideChatToMain: async (input) => {
    if (typeof input?.content === 'string') {
      const trimmed = input.content.trim()
      if (utf8ByteLength(trimmed) > SIDE_CHAT_SYNC_INLINE_BYTES)
        throw new RangeError('Inline side-chat sync content exceeds the 64 KiB limit.')
      return invoke(IPC_CHANNELS.sideChatSyncMain, { ...input, content: trimmed })
    }
    return invoke(IPC_CHANNELS.sideChatSyncMain, input)
  },
  readSyncSideChatReceipt: (input) => invoke(IPC_CHANNELS.sideChatSyncMainReceipt, input),
  writeConversationImage: (input) => invoke(IPC_CHANNELS.conversationImageWrite, input),
  chooseConversationImages: (input) => invoke(IPC_CHANNELS.conversationImageChoose, input),
  readConversationImage: (input) => invoke(IPC_CHANNELS.conversationImageRead, input),
  writeConversationInput: async (input) => {
    if (
      input?.type === 'append' &&
      typeof input.text === 'string' &&
      input.text.length > CONVERSATION_INPUT_PART_CHARS
    )
      throw new RangeError('Input write exceeds its transport budget.')
    return invoke(IPC_CHANNELS.conversationInput, input)
  },
  sendConversationMessage: (input) => invoke(IPC_CHANNELS.conversationSend, input),
  steerQueuedConversationMessage: (input) =>
    invoke(IPC_CHANNELS.steerQueuedConversationMessage, input),
  returnQueuedConversationMessage: (input) =>
    invoke(IPC_CHANNELS.returnQueuedConversationMessage, input),
  removeQueuedConversationMessage: (input) =>
    invoke(IPC_CHANNELS.removeQueuedConversationMessage, input),
  resumeConversationQueue: (input) => invoke(IPC_CHANNELS.resumeConversationQueue, input),
  setConversationQueueEnabled: (input) => invoke(IPC_CHANNELS.setConversationQueueEnabled, input),
  stopConversation: (input) => invoke(IPC_CHANNELS.conversationStop, input),
  recoverOccupiedNativeContext: (input) =>
    invoke(IPC_CHANNELS.conversationRecoverOccupiedContext, input),
  saveCommentDraft: (input) => invoke(IPC_CHANNELS.commentDraftSave, input),
  removeCommentDraft: (input) => invoke(IPC_CHANNELS.commentDraftRemove, input),
  resolveCommentSource: (sessionId, commentId) =>
    invoke(IPC_CHANNELS.commentSourceResolve, sessionId, commentId),
  resolveReturnedInput: (input) => invoke(IPC_CHANNELS.conversationReturnedInput, input),
  readProjectFile: (input) => invoke(IPC_CHANNELS.projectFileRead, input),
  readProjectImage: (input) => invoke(IPC_CHANNELS.projectImageRead, input),
  cancelProjectPreviewRead: (requestId) => invoke(IPC_CHANNELS.projectPreviewCancel, requestId),
  revealLocalFile: (input) => invoke(IPC_CHANNELS.localFileReveal, input),
  openLocalHtmlInBrowser: (input) => invoke(IPC_CHANNELS.localHtmlBrowserOpen, input),
  readWorkspaceChanges: (input) => invoke(IPC_CHANNELS.workspaceChangesRead, input),
  readWorkspaceChangeFile: (input) => invoke(IPC_CHANNELS.workspaceChangeFileRead, input),
  undoWorkspaceChanges: (input) => invoke(IPC_CHANNELS.workspaceChangesUndo, input),
  listSessionCheckpoints: (input) => invoke(IPC_CHANNELS.sessionCheckpointsList, input),
  previewSessionCheckpointRestore: (input) =>
    invoke(IPC_CHANNELS.sessionCheckpointRestorePreview, input),
  restoreSessionCheckpoint: (input) => invoke(IPC_CHANNELS.sessionCheckpointRestore, input),
  restoreAndForkSessionCheckpoint: (input) =>
    invoke(IPC_CHANNELS.sessionCheckpointRestoreAndFork, input),
  readSessionLineOrigins: (input) => invoke(IPC_CHANNELS.sessionLineOriginsRead, input),
  listSessionChangeSteps: (input) => invoke(IPC_CHANNELS.sessionChangeStepsList, input),
  readSessionDiff: (input) => invoke(IPC_CHANNELS.sessionDiffRead, input),
  readSessionDiffFile: (input) => invoke(IPC_CHANNELS.sessionDiffFileRead, input),
  readWorkingTreeDiff: (input) => invoke(IPC_CHANNELS.workingTreeDiffRead, input),
  readWorkingTreeDiffFile: (input) => invoke(IPC_CHANNELS.workingTreeDiffFileRead, input),
  listProjectDirectory: (input) => invoke(IPC_CHANNELS.projectDirectoryList, input),
  readCodeTrail: (input) => invoke(IPC_CHANNELS.readCodeTrail, input),
  listCodeReviewDecisions: (input) => invoke(IPC_CHANNELS.codeReviewDecisionsList, input),
  setCodeReviewDecision: (input) => invoke(IPC_CHANNELS.codeReviewDecisionSet, input),
  clearCodeReviewDecisions: (input) => invoke(IPC_CHANNELS.codeReviewDecisionsClear, input),
  rejectWorkspaceHunk: (input) => invoke(IPC_CHANNELS.workspaceHunkReject, input),
  attachCodeIntelligence: (input) => invoke(IPC_CHANNELS.attachCodeIntelligence, input),
  releaseCodeIntelligence: (input) => invoke(IPC_CHANNELS.releaseCodeIntelligence, input),
  getCodeIntelligenceStatus: (input) => invoke(IPC_CHANNELS.getCodeIntelligenceStatus, input),
  reprobeCodeIntelligenceServer: (input) =>
    invoke(IPC_CHANNELS.reprobeCodeIntelligenceServer, input),
  configureCodeIntelligenceServer: (input) =>
    invoke(IPC_CHANNELS.configureCodeIntelligenceServer, input),
  syncCodeIntelligenceDocuments: (input) =>
    invoke(IPC_CHANNELS.syncCodeIntelligenceDocuments, input),
  queryCodeLocations: (input) => invoke(IPC_CHANNELS.queryCodeLocations, input),
  readCodeHover: (input) => invoke(IPC_CHANNELS.readCodeHover, input),
  readCodeSymbols: (input) => invoke(IPC_CHANNELS.readCodeSymbols, input),
  searchWorkspaceText: (input) => invoke(IPC_CHANNELS.searchWorkspaceText, input),
  readCodeTarget: (input) => invoke(IPC_CHANNELS.readCodeTarget, input),
  cancelCodeIntelligenceRequest: (input) =>
    invoke(IPC_CHANNELS.cancelCodeIntelligenceRequest, input),
  selectCodeIntelligenceExecutable: (input) =>
    invoke(IPC_CHANNELS.selectCodeIntelligenceExecutable, input),
  onCodeIntelligenceChanged: eventSubscription(
    IPC_CHANNELS.codeIntelligenceChanged,
    guards.codeIntelligenceChanged,
    'business',
  ),
  listInstalledEditors: (input) =>
    invoke(IPC_CHANNELS.externalEditorsList, input === undefined ? {} : input),
  openInEditor: (input) => invoke(IPC_CHANNELS.externalEditorOpen, input),
  onConversationChanged,
  getAppearanceSettings: () => invoke(IPC_CHANNELS.appearanceGet),
  updateAppearanceSettings: (input) => invoke(IPC_CHANNELS.appearanceUpdate, input),
  resetAppearanceSettings: (input) => invoke(IPC_CHANNELS.appearanceReset, input),
  onAppearanceSettingsChanged,
  initialLocale: readInitialLocale(),
  getLocaleSettings: () => invoke(IPC_CHANNELS.localeGet),
  updateLocaleSettings: (input) => invoke(IPC_CHANNELS.localeUpdate, input),
  onLocaleChanged,
  getProviderUsage: (input) => invoke(IPC_CHANNELS.providerUsageGet, input),
  refreshProviderUsage: (input) => invoke(IPC_CHANNELS.providerUsageRefresh, input),
  cancelProviderUsage: (input) => invoke(IPC_CHANNELS.providerUsageCancel, input),
  listTerminals: (input) => invoke(IPC_CHANNELS.terminalList, input),
  createTerminal: (input) => invoke(IPC_CHANNELS.terminalCreate, input),
  claimTerminalControl: (input) => invoke(IPC_CHANNELS.terminalClaimControl, input),
  subscribeTerminal: (input) => terminalPortClient.subscribeTerminal(input),
  unsubscribeTerminal: (input) => terminalPortClient.unsubscribeTerminal(input),
  ackTerminalOutput: (input) => terminalPortClient.ackTerminalOutput(input),
  releaseProjectTerminalViews: (input) => terminalPortClient.releaseProjectTerminalViews(input),
  writeTerminal: (input) => invoke(IPC_CHANNELS.terminalWrite, input),
  resizeTerminal: (input) => invoke(IPC_CHANNELS.terminalResize, input),
  closeTerminal: (input) => invoke(IPC_CHANNELS.terminalClose, input),
  readTerminalSnapshot: (input) => invoke(IPC_CHANNELS.terminalReadSnapshot, input),
  readRemoteTerminalView: (input) => invoke(IPC_CHANNELS.terminalReadRemoteView, input),
  getRemoteTerminalCapabilities: () => invoke(IPC_CHANNELS.terminalRemoteCapabilities),
  readTerminalTail: (input) => invoke(IPC_CHANNELS.terminalReadTail, input),
  getSessionUsage: (input) => invoke(IPC_CHANNELS.conversationUsageGet, input),
  respondLoopBreaker: (input) => invoke(IPC_CHANNELS.conversationBreakerRespond, input),
  listProjectScripts: (input) => invoke(IPC_CHANNELS.projectScriptsList, input),
  saveProjectScript: (input) => invoke(IPC_CHANNELS.projectScriptSave, input),
  deleteProjectScript: (input) => invoke(IPC_CHANNELS.projectScriptDelete, input),
  reorderProjectScripts: (input) => invoke(IPC_CHANNELS.projectScriptReorder, input),
  previewPackageJsonScripts: (input) =>
    invoke(IPC_CHANNELS.projectScriptsPreviewPackageJson, input),
  runProjectScript: (input) => invoke(IPC_CHANNELS.projectScriptRun, input),
  consumeTerminalLastExitNotice: () => invoke(IPC_CHANNELS.terminalLastExitNotice),
  onTerminalOutput,
  onTerminalState,
  resolveWorkspaceSearchHit: (input) => invoke(IPC_CHANNELS.workspaceSearchResolve, input),
  searchWorkspace: (input) => invoke(IPC_CHANNELS.workspaceSearch, input),
  searchWorkspaceFiles: (input) => invoke(IPC_CHANNELS.workspaceSearchFiles, input),
  searchConversationMentions: (input) => invoke(IPC_CHANNELS.workspaceSearchConversations, input),
  readConversationMentionPreview: (input) =>
    invoke(IPC_CHANNELS.workspacePreviewConversationMention, input),
  getRemoteControlStatus: () => invoke(IPC_CHANNELS.remoteControlGetStatus),
  onRemoteControlChanged,
  onRemoteHostCatalogChanged,
  saveRemoteRelaySettings: (input) => invoke(IPC_CHANNELS.remoteControlSaveRelay, input),
  clearRemoteRelaySettings: () => invoke(IPC_CHANNELS.remoteControlClearRelay),
  setRemoteHostEnabled: (input) => invoke(IPC_CHANNELS.remoteControlSetHostEnabled, input),
  setRemoteTerminalAccess: (input) => invoke(IPC_CHANNELS.remoteControlSetTerminalAccess, input),
  startRemotePairing: () => invoke(IPC_CHANNELS.remoteControlStartPairing),
  cancelRemotePairing: () => invoke(IPC_CHANNELS.remoteControlCancelPairing),
  confirmRemotePairingSas: (input) => invoke(IPC_CHANNELS.remoteControlConfirmPairingSas, input),
  disconnectRemoteClient: (input) => invoke(IPC_CHANNELS.remoteControlDisconnectClient, input),
  revokeRemoteClient: (input) => invoke(IPC_CHANNELS.remoteControlRevokeClient, input),
  pairWithRemoteHost: (input) => invoke(IPC_CHANNELS.remoteControlPairWithHost, input),
  cancelRemoteClientPairing: () => invoke(IPC_CHANNELS.remoteControlCancelClientPairing),
  disconnectRemoteHost: (input) => invoke(IPC_CHANNELS.remoteControlDisconnectHost, input),
  removeRemoteHost: (input) => invoke(IPC_CHANNELS.remoteControlRemoveHost, input),
  activateRemoteHost: (input) => invoke(IPC_CHANNELS.remoteControlActivateHost, input),
  setRemoteSidebarOrder: (input) => invoke(IPC_CHANNELS.remoteControlSetSidebarOrder, input),
  readRemoteHostCatalog: (input) => invoke(IPC_CHANNELS.remoteControlReadHostCatalog, input),
  localTelemetry: {
    getStatus: () => invoke(IPC_CHANNELS.localTelemetryStatus),
    getState: () => invoke(IPC_CHANNELS.localTelemetryGetState),
    onCapturePrompt: onLocalTelemetryCapturePrompt,
    onAnalysisEvent: onLocalTelemetryAnalysisEvent,
    prepareCapture: (input) => invoke(IPC_CHANNELS.localTelemetryPrepareCapture, input),
    triggerCapture: () => invoke(IPC_CHANNELS.localTelemetryTriggerCapture),
    openSnapshotsFolder: () => invoke(IPC_CHANNELS.localTelemetryOpenFolder),
    saveSnapshot: (input) => invoke(IPC_CHANNELS.localTelemetrySave, input),
    cancelCapture: (input) => invoke(IPC_CHANNELS.localTelemetryCancel, input),
    revealPath: (input) => invoke(IPC_CHANNELS.localTelemetryReveal, input),
  },
}

contextBridge.exposeInMainWorld('pact', bridge)
