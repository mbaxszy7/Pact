import { contextBridge, ipcRenderer } from 'electron'

import type { DesktopBridge } from '@pact/contracts'

import {
  appearanceSnapshotSchema,
  updateStateSchema,
  updateNoticeResultSchema,
  conversationMentionPreviewInputSchema,
  conversationMentionPreviewResultSchema,
  conversationMentionSearchInputSchema,
  conversationMentionSearchResultSchema,
  conversationPatchSchema,
  diagnosticStatusSchema,
  composerEditCommandSchema,
  externalEditorListInputSchema,
  externalEditorListResultSchema,
  externalEditorOpenInputSchema,
  externalEditorOpenResultSchema,
  IPC_CHANNELS,
  localeSnapshotSchema,
  localeUpdateInputSchema,
  projectNameChangeSchema,
  rpcResultSchema,
  runtimeHealthSchema,
  rendererFaultSchema,
  transcriptScrollDiagnosticInputSchema,
  monacoIpcObservationSchema,
  projectContextSchema,
  projectImageReadInputSchema,
  projectImageSchema,
  recoverOccupiedContextInputSchema,
  localFileRevealInputSchema,
  localFileRevealResultSchema,
  localHtmlBrowserOpenInputSchema,
  localHtmlBrowserOpenResultSchema,
  projectDirectoryOpenResultSchema,
  projectSessionDefaultsEditorStateSchema,
  projectSessionDefaultsStateSchema,
  projectWorktreeOverviewSchema,
  sessionWorktreeMainInspectionSchema,
  sessionWorktreeExitInspectionSchema,
  sessionWorktreeMutationResultSchema,
  worktreeCommitResultSchema,
  worktreeDeliveryStatusSchema,
  worktreeSquashMergeResultSchema,
  worktreeUndoMergeResultSchema,
  workspaceArchivePreviewSchema,
  workspaceArchiveReceiptSchema,
  nativeSessionResolveInputSchema,
  nativeSessionOpenInputSchema,
  nativeAttentionReadInputSchema,
  nativeAttentionPageSchema,
  nativePresenceVersionSchema,
  nativeNavigationIntentSchema,
  nativeNavigationAckInputSchema,
  nativeNavigationAckResultSchema,
  nativeQuitStateSchema,
  nativeQuitDecisionInputSchema,
  nativeQuitDecisionResultSchema,
  nativeSessionOpenedResultSchema,
  sessionReminderActionSchema,
  sessionReminderActionResultSchema,
  sessionReminderStateSchema,
  sessionCatalogChangeSchema,
  sessionCatalogPushEventSchema,
  runtimePreparationInvalidatedEventSchema,
  sessionDeletePreviewSchema,
  sessionDeleteReceiptSchema,
  providerUsageCancelInputSchema,
  providerUsageCancelResultSchema,
  providerUsageReadInputSchema,
  providerUsageRefreshInputSchema,
  providerUsageSnapshotSchema,
  createSideChatInputSchema,
  createSideChatReceiptSchema,
  discardEmptySideChatInputSchema,
  discardEmptySideChatResultSchema,
  readSideChatReceiptInputSchema,
  listSideChatsInputSchema,
  listSideChatsPageSchema,
  loopBreakerActionInputSchema,
  loopBreakerActionResultSchema,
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
  runtimeAgentEnabledUpdateSchema,
  runtimeExecutablePathResetSchema,
  runtimePreparationGetInputSchema,
  sessionUsageGetInputSchema,
  sessionUsageSnapshotSchema,
  sideChatSyncMainInputSchema,
  sideChatSyncMainReceiptSchema,
  terminalClaimControlInputSchema,
  terminalClaimControlResultSchema,
  terminalCloseInputSchema,
  terminalCloseResultSchema,
  terminalCreateInputSchema,
  terminalLastExitNoticeResultSchema,
  terminalListInputSchema,
  terminalListResultSchema,
  terminalOutputEventSchema,
  terminalRemoteViewInputSchema,
  terminalRemoteViewResultSchema,
  terminalResizeInputSchema,
  terminalResizeResultSchema,
  terminalSnapshotInputSchema,
  terminalSnapshotResultSchema,
  terminalStateEventSchema,
  terminalSummarySchema,
  terminalTailReadInputSchema,
  terminalTailReadResultSchema,
  terminalWriteInputSchema,
  terminalWriteResultSchema,
  workspaceFileSearchInputSchema,
  workspaceFileSearchResultSchema,
  projectDirectoryListInputSchema,
  projectDirectoryListResultSchema,
  readCodeTrailInputSchema,
  readCodeTrailResultSchema,
  codeReviewDecisionsListInputSchema,
  codeReviewDecisionsListResultSchema,
  codeReviewDecisionSetInputSchema,
  codeReviewDecisionSetResultSchema,
  codeReviewDecisionsClearInputSchema,
  codeReviewDecisionsClearResultSchema,
  workspaceHunkRejectInputSchema,
  workspaceHunkRejectResultSchema,
  workspaceSymbolDefinitionsInputSchema,
  workspaceSymbolDefinitionsResultSchema,
  workspaceSearchResolveInputSchema,
  workspaceSearchResolutionSchema,
  workspaceSearchInputSchema,
  workspaceSearchResultSchema,
  remoteControlActivateHostInputSchema,
  remoteControlDeviceIdInputSchema,
  remoteControlHostEnabledInputSchema,
  remoteControlPairWithHostInputSchema,
  remoteControlSasConfirmInputSchema,
  remoteControlTerminalAccessInputSchema,
  remoteTerminalCapabilitiesSchema,
  remoteControlSidebarOrderInputSchema,
  remoteControlStatusSchema,
  remoteHostCatalogEventSchema,
  remoteHostCatalogSnapshotSchema,
  remoteRelaySettingsInputSchema,
  localTelemetryAnalysisEventSchema,
  localTelemetryCancelInputSchema,
  localTelemetryCancelResultSchema,
  localTelemetryCapturePromptSchema,
  localTelemetryOpenFolderResultSchema,
  localTelemetryPrepareCaptureInputSchema,
  localTelemetryPrepareCaptureResultSchema,
  localTelemetryRevealInputSchema,
  localTelemetryRevealResultSchema,
  localTelemetrySaveInputSchema,
  localTelemetrySaveResultSchema,
  localTelemetryStateSnapshotSchema,
  localTelemetryStatusSchema,
  localTelemetryTriggerResultSchema,
} from '@pact/contracts'
import {
  hasLogicalIpcFixtureNonce,
  LogicalIpcTrafficCollector,
  logicalIpcTrafficSnapshot,
} from '@pact/shared/logical-ipc-traffic'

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
  schema: {
    safeParse(input: unknown): { success: true; data: T } | { success: false }
  },
  lane: 'business' | 'control',
  lazyObserve = false,
): (listener: (input: T) => void) => () => void {
  let observeInstalled = false
  const installObserver = (): void => {
    if (!traffic || observeInstalled) return
    observeInstalled = true
    // Fixed observation taps own no consumer registry. Actual business
    // registrations keep Electron's duplicate and dispatch-snapshot semantics.
    const observe = (_event: Electron.IpcRendererEvent, raw: unknown): void => {
      try {
        if (schema.safeParse(raw).success) traffic.record('main-renderer.event', lane, raw)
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
      const parsed = schema.safeParse(raw)
      if (parsed.success) listener(parsed.data)
    }
    ipcRenderer.on(channel, handle)
    return () => ipcRenderer.removeListener(channel, handle)
  }
}

const onComposerEditCommand = eventSubscription(
  IPC_CHANNELS.composerEditCommand,
  composerEditCommandSchema,
  'business',
)
const onDiagnosticStatusChanged = eventSubscription(
  IPC_CHANNELS.diagnosticChanged,
  diagnosticStatusSchema,
  'control',
)
const onConversationChanged = eventSubscription(
  IPC_CHANNELS.conversationChanged,
  conversationPatchSchema,
  'business',
)
const onUpdateStateChanged = eventSubscription(
  IPC_CHANNELS.updatesChanged,
  updateStateSchema,
  'business',
)
const onAppearanceSettingsChanged = eventSubscription(
  IPC_CHANNELS.appearanceChanged,
  appearanceSnapshotSchema,
  'business',
)
const onLocaleChanged = eventSubscription(
  IPC_CHANNELS.localeChanged,
  localeSnapshotSchema,
  'business',
)
const onRemoteControlChanged = eventSubscription(
  IPC_CHANNELS.remoteControlChanged,
  remoteControlStatusSchema,
  'business',
)
const onRemoteHostCatalogChanged = eventSubscription(
  IPC_CHANNELS.remoteHostCatalogChanged,
  remoteHostCatalogEventSchema,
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

const onNativePresenceChanged = eventSubscription(
  IPC_CHANNELS.nativePresenceChanged,
  nativePresenceVersionSchema,
  'business',
)

const onNativeNavigationChanged = eventSubscription(
  IPC_CHANNELS.nativeNavigationChanged,
  nativeNavigationIntentSchema,
  'business',
)

const onNativeQuitStateChanged = eventSubscription(
  IPC_CHANNELS.nativeQuitChanged,
  nativeQuitStateSchema.nullable(),
  'business',
)

const onSessionReminderChanged = eventSubscription(
  IPC_CHANNELS.sessionReminderChanged,
  sessionReminderStateSchema,
  'business',
)

const onSessionCatalogChanged = eventSubscription(
  IPC_CHANNELS.sessionCatalogChanged,
  sessionCatalogPushEventSchema,
  'business',
)

const onRuntimePreparationInvalidated = eventSubscription(
  IPC_CHANNELS.runtimePreparationInvalidated,
  runtimePreparationInvalidatedEventSchema,
  'business',
)

const onLocalTelemetryCapturePrompt = eventSubscription(
  IPC_CHANNELS.localTelemetryCapturePrompt,
  localTelemetryCapturePromptSchema,
  'control',
  true,
)

const onLocalTelemetryAnalysisEvent = eventSubscription(
  IPC_CHANNELS.localTelemetryAnalysisEvent,
  localTelemetryAnalysisEventSchema,
  'control',
  true,
)

const onTerminalOutputFallback = eventSubscription(
  IPC_CHANNELS.terminalOutput,
  terminalOutputEventSchema,
  'business',
)

const terminalPortClient = new PreloadTerminalPortClient({
  ipcRenderer,
  invoke,
  fallbackOnTerminalOutput: onTerminalOutputFallback,
  bridgeTraffic: traffic,
  portTraffic: terminalPortTraffic,
})
eventCleanup.push(() => terminalPortClient.dispose())

const onTerminalOutput: DesktopBridge['onTerminalOutput'] = (listener) =>
  terminalPortClient.onTerminalOutput(listener)

const onTerminalStateRaw = eventSubscription(
  IPC_CHANNELS.terminalState,
  terminalStateEventSchema,
  'business',
)
const onTerminalState: DesktopBridge['onTerminalState'] = (listener) =>
  onTerminalStateRaw((event) => {
    if (event.kind === 'removed') {
      terminalPortClient.closePortsForTerminal(event.terminalId)
    }
    listener(event)
  })

const bridge: DesktopBridge = {
  getUpdateState: async () =>
    rpcResultSchema(updateStateSchema).parse(await invoke(IPC_CHANNELS.updatesGet)),
  checkForUpdates: async () =>
    rpcResultSchema(updateStateSchema).parse(await invoke(IPC_CHANNELS.updatesCheck)),
  setUpdatePreferences: async (input) =>
    rpcResultSchema(updateStateSchema).parse(await invoke(IPC_CHANNELS.updatesPreferences, input)),
  claimUpdateNotice: async (input) =>
    rpcResultSchema(updateNoticeResultSchema).parse(
      await invoke(IPC_CHANNELS.updatesClaimNotice, input),
    ),
  onUpdateStateChanged,
  resolveNativeSession: async (input) =>
    rpcResultSchema(sessionCatalogChangeSchema).parse(
      await invoke(IPC_CHANNELS.nativeSessionResolve, nativeSessionResolveInputSchema.parse(input)),
    ),
  recordNativeSessionOpened: async (input) =>
    rpcResultSchema(nativeSessionOpenedResultSchema).parse(
      await invoke(IPC_CHANNELS.nativeSessionOpened, nativeSessionOpenInputSchema.parse(input)),
    ),
  readNativeAttention: async (input) =>
    rpcResultSchema(nativeAttentionPageSchema).parse(
      await invoke(IPC_CHANNELS.nativeAttentionRead, nativeAttentionReadInputSchema.parse(input)),
    ),
  onNativePresenceChanged,
  getNativeNavigation: async () =>
    rpcResultSchema(nativeNavigationIntentSchema.nullable()).parse(
      await invoke(IPC_CHANNELS.nativeNavigationGet),
    ),
  acknowledgeNativeNavigation: async (input) =>
    rpcResultSchema(nativeNavigationAckResultSchema).parse(
      await invoke(IPC_CHANNELS.nativeNavigationAck, nativeNavigationAckInputSchema.parse(input)),
    ),
  onNativeNavigationChanged,
  getNativeQuitState: async () =>
    rpcResultSchema(nativeQuitStateSchema.nullable()).parse(
      await invoke(IPC_CHANNELS.nativeQuitGet),
    ),
  respondNativeQuit: async (input) =>
    rpcResultSchema(nativeQuitDecisionResultSchema).parse(
      await invoke(IPC_CHANNELS.nativeQuitRespond, nativeQuitDecisionInputSchema.parse(input)),
    ),
  onNativeQuitStateChanged,
  onSessionReminderChanged,
  onSessionCatalogChanged,
  viewSessionReminder: async (input) =>
    rpcResultSchema(sessionReminderActionResultSchema).parse(
      await invoke(IPC_CHANNELS.sessionReminderView, sessionReminderActionSchema.parse(input)),
    ),
  dismissSessionReminder: async (input) =>
    rpcResultSchema(sessionReminderActionResultSchema).parse(
      await invoke(IPC_CHANNELS.sessionReminderDismiss, sessionReminderActionSchema.parse(input)),
    ),
  prepareWorkspaceArchive: async (input) =>
    rpcResultSchema(workspaceArchivePreviewSchema).parse(
      await invoke(IPC_CHANNELS.workspaceArchivePrepare, input),
    ),
  readWorkspaceArchive: async (input) =>
    rpcResultSchema(workspaceArchiveReceiptSchema).parse(
      await invoke(IPC_CHANNELS.workspaceArchiveRead, input),
    ),
  cancelWorkspaceArchive: async (input) =>
    rpcResultSchema(workspaceArchiveReceiptSchema).parse(
      await invoke(IPC_CHANNELS.workspaceArchiveCancel, input),
    ),
  ...(monacoTraffic
    ? {
        observeMonacoWorkerTraffic: (
          input: import('@pact/contracts').MonacoIpcObservation,
        ): void => {
          const parsed = monacoIpcObservationSchema.safeParse(input)
          if (!parsed.success) {
            monacoTraffic.invalidate('unvalidated_message')
            return
          }
          if (parsed.data.type === 'message')
            monacoTraffic.recordMeasurement(
              parsed.data.category,
              'business',
              parsed.data.measurement,
            )
          else if (parsed.data.type === 'created') {
            monacoTraffic.beginTransport()
            monacoTraffic.invalidate('cleanup_unavailable') // No Browser API acknowledges physical Worker settlement.
          } else if (parsed.data.type === 'transport-error')
            monacoTraffic.invalidate('transport_error')
          else monacoTraffic.invalidate('cleanup_unavailable') // Browser terminate() has no physical settlement receipt.
        },
      }
    : {}),
  setComposerEditingState: (input) => invoke(IPC_CHANNELS.composerEditingState, input),
  settleComposerEdit: (input) => invoke(IPC_CHANNELS.composerEditReceipt, input),
  onComposerEditCommand,
  getDiagnosticStatus: () => invoke(IPC_CHANNELS.diagnosticStatus),
  reportRendererFault: (fault) => {
    try {
      ipcRenderer.send(IPC_CHANNELS.rendererFault, fault)
      if (traffic) {
        if (rendererFaultSchema.safeParse(fault).success)
          traffic.record('renderer-main.send', 'control', [fault])
        else traffic.invalidate('unvalidated_message')
      }
    } catch {
      traffic?.invalidate('transport_error')
      // Fault diagnostics are best effort and must not create another Renderer error.
    }
  },
  reportTranscriptScrollDiagnostic: (input) => {
    let parsed: ReturnType<typeof transcriptScrollDiagnosticInputSchema.safeParse>
    try {
      parsed = transcriptScrollDiagnosticInputSchema.safeParse(input)
    } catch {
      return
    }
    if (!parsed.success) return
    try {
      ipcRenderer.send(IPC_CHANNELS.transcriptScrollDiagnostic, parsed.data)
      traffic?.record('renderer-main.send', 'control', [parsed.data])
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
    const raw = await invoke(IPC_CHANNELS.runtimeHealth)
    if (!traffic) return raw
    const parsed = rpcResultSchema(runtimeHealthSchema).safeParse(raw)
    if (!parsed.success) {
      traffic.invalidate('unvalidated_message')
      return raw
    }
    if (!parsed.data.ok || !parsed.data.value.ipcTraffic) return raw
    const observation = parsed.data.value.ipcTraffic
    return {
      ...parsed.data,
      value: {
        ...parsed.data.value,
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
  getRuntimePreparation: async (input) =>
    input === undefined
      ? invoke(IPC_CHANNELS.runtimePreparationGet)
      : invoke(IPC_CHANNELS.runtimePreparationGet, runtimePreparationGetInputSchema.parse(input)),
  onRuntimePreparationInvalidated,
  chooseRuntimeExecutable: (agentId) => invoke(IPC_CHANNELS.runtimeExecutableChoose, agentId),
  setRuntimeAgentEnabled: (input) =>
    invoke(IPC_CHANNELS.runtimeAgentEnabledSet, runtimeAgentEnabledUpdateSchema.parse(input)),
  resetRuntimeExecutablePath: (input) =>
    invoke(IPC_CHANNELS.runtimeExecutableReset, runtimeExecutablePathResetSchema.parse(input)),
  getDefaultSessionSettingsEditorState: (requestedAgents) =>
    requestedAgents !== undefined
      ? invoke(IPC_CHANNELS.defaultSessionSettingsGet, requestedAgents)
      : invoke(IPC_CHANNELS.defaultSessionSettingsGet),
  saveDefaultSessionSettings: (input) => invoke(IPC_CHANNELS.defaultSessionSettingsSave, input),
  getProjectCatalog: () => invoke(IPC_CHANNELS.projectCatalogGet),
  readProjectContext: async (input) => {
    const result = rpcResultSchema(projectContextSchema).safeParse(
      await invoke(IPC_CHANNELS.projectContextRead, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid project context response.' } }
  },
  openProjectDirectory: async (input) => {
    const result = rpcResultSchema(projectDirectoryOpenResultSchema).safeParse(
      await invoke(IPC_CHANNELS.projectDirectoryOpen, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid folder open response.' } }
  },
  chooseAndAddProject: () => invoke(IPC_CHANNELS.projectCatalogChooseAndAdd),
  archiveProject: (projectId, operationId, targetHostKey) =>
    targetHostKey !== undefined
      ? invoke(IPC_CHANNELS.projectCatalogArchive, projectId, operationId, targetHostKey)
      : invoke(IPC_CHANNELS.projectCatalogArchive, projectId, operationId),
  restoreProject: (projectId, targetHostKey) =>
    targetHostKey !== undefined
      ? invoke(IPC_CHANNELS.projectCatalogRestore, projectId, targetHostKey)
      : invoke(IPC_CHANNELS.projectCatalogRestore, projectId),
  renameProject: async (input) => {
    const result = rpcResultSchema(projectNameChangeSchema).safeParse(
      await invoke(IPC_CHANNELS.projectCatalogRename, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid Project rename response.' } }
  },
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
  prepareDeleteSession: async (input) => {
    const result = rpcResultSchema(sessionDeletePreviewSchema).safeParse(
      await invoke(IPC_CHANNELS.sessionDeletePrepare, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid delete session preview.' } }
  },
  confirmDeleteSession: async (input) => {
    const result = rpcResultSchema(sessionDeleteReceiptSchema).safeParse(
      await invoke(IPC_CHANNELS.sessionDeleteConfirm, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid delete session receipt.' } }
  },
  listProjectWorktrees: async (input) => {
    const result = rpcResultSchema(projectWorktreeOverviewSchema).safeParse(
      await invoke(IPC_CHANNELS.projectWorktreesList, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid project worktrees response.' } }
  },
  inspectMainForWorktreePromotion: async (input) => {
    const result = rpcResultSchema(sessionWorktreeMainInspectionSchema).safeParse(
      await invoke(IPC_CHANNELS.sessionWorktreeInspectMain, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid Main inspection response.' } }
  },
  inspectWorktreeForExit: async (input) => {
    const result = rpcResultSchema(sessionWorktreeExitInspectionSchema).safeParse(
      await invoke(IPC_CHANNELS.sessionWorktreeInspectExit, input),
    )
    return result.success
      ? result.data
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Invalid worktree exit inspection response.' },
        }
  },
  bindSessionWorktree: async (input) => {
    const result = rpcResultSchema(sessionWorktreeMutationResultSchema).safeParse(
      await invoke(IPC_CHANNELS.sessionWorktreeBind, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid session worktree response.' } }
  },
  recreateSessionWorktree: async (input) => {
    const result = rpcResultSchema(sessionWorktreeMutationResultSchema).safeParse(
      await invoke(IPC_CHANNELS.sessionWorktreeRecreate, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid worktree recreate response.' } }
  },
  inspectWorktreeDelivery: async (input) => {
    const result = rpcResultSchema(worktreeDeliveryStatusSchema).safeParse(
      await invoke(IPC_CHANNELS.worktreeDeliveryInspect, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid worktree delivery response.' } }
  },
  commitWorktree: async (input) => {
    const result = rpcResultSchema(worktreeCommitResultSchema).safeParse(
      await invoke(IPC_CHANNELS.worktreeDeliveryCommit, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid worktree commit response.' } }
  },
  squashMergeWorktree: async (input) => {
    const result = rpcResultSchema(worktreeSquashMergeResultSchema).safeParse(
      await invoke(IPC_CHANNELS.worktreeDeliverySquashMerge, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid squash merge response.' } }
  },
  undoWorktreeMerge: async (input) => {
    const result = rpcResultSchema(worktreeUndoMergeResultSchema).safeParse(
      await invoke(IPC_CHANNELS.worktreeDeliveryUndoMerge, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid undo merge response.' } }
  },
  setSessionSidebarHidden: (input) => invoke(IPC_CHANNELS.sessionSidebarHiddenSet, input),
  setSessionPinned: async (input) => {
    const result = rpcResultSchema(sessionCatalogChangeSchema).safeParse(
      await invoke(IPC_CHANNELS.sessionPinSet, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid session pin response.' } }
  },
  getProjectSessionDefaultsEditorState: async (input) => {
    const result = rpcResultSchema(projectSessionDefaultsEditorStateSchema).safeParse(
      await invoke(IPC_CHANNELS.projectSessionDefaultsGet, input),
    )
    return result.success
      ? result.data
      : { ok: false, error: { code: 'INTERNAL', message: 'Invalid project defaults response.' } }
  },
  saveProjectSessionDefaults: async (input) => {
    const result = rpcResultSchema(projectSessionDefaultsStateSchema).safeParse(
      await invoke(IPC_CHANNELS.projectSessionDefaultsSave, input),
    )
    return result.success
      ? result.data
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Invalid project defaults save response.' },
        }
  },
  resetProjectSessionDefaults: async (input) => {
    const result = rpcResultSchema(projectSessionDefaultsStateSchema).safeParse(
      await invoke(IPC_CHANNELS.projectSessionDefaultsReset, input),
    )
    return result.success
      ? result.data
      : {
          ok: false,
          error: { code: 'INTERNAL', message: 'Invalid project defaults reset response.' },
        }
  },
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
  createSideChat: async (input) =>
    rpcResultSchema(createSideChatReceiptSchema).parse(
      await invoke(IPC_CHANNELS.sideChatCreate, createSideChatInputSchema.parse(input)),
    ),
  readCreateSideChatReceipt: async (input) =>
    rpcResultSchema(createSideChatReceiptSchema.nullable()).parse(
      await invoke(IPC_CHANNELS.sideChatCreateReceipt, readSideChatReceiptInputSchema.parse(input)),
    ),
  listSideChats: async (input) =>
    rpcResultSchema(listSideChatsPageSchema).parse(
      await invoke(IPC_CHANNELS.sideChatList, listSideChatsInputSchema.parse(input)),
    ),
  discardEmptySideChat: async (input) =>
    rpcResultSchema(discardEmptySideChatResultSchema).parse(
      await invoke(IPC_CHANNELS.sideChatDiscardEmpty, discardEmptySideChatInputSchema.parse(input)),
    ),
  syncSideChatToMain: async (input) =>
    rpcResultSchema(sideChatSyncMainReceiptSchema).parse(
      await invoke(IPC_CHANNELS.sideChatSyncMain, sideChatSyncMainInputSchema.parse(input)),
    ),
  readSyncSideChatReceipt: async (input) =>
    rpcResultSchema(sideChatSyncMainReceiptSchema.nullable()).parse(
      await invoke(
        IPC_CHANNELS.sideChatSyncMainReceipt,
        readSideChatReceiptInputSchema.parse(input),
      ),
    ),
  writeConversationImage: (input) => invoke(IPC_CHANNELS.conversationImageWrite, input),
  chooseConversationImages: (input) => invoke(IPC_CHANNELS.conversationImageChoose, input),
  readConversationImage: (input) => invoke(IPC_CHANNELS.conversationImageRead, input),
  writeConversationInput: (input) => invoke(IPC_CHANNELS.conversationInput, input),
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
  recoverOccupiedNativeContext: async (input) =>
    rpcResultSchema(conversationPatchSchema).parse(
      await invoke(
        IPC_CHANNELS.conversationRecoverOccupiedContext,
        recoverOccupiedContextInputSchema.parse(input),
      ),
    ),
  saveCommentDraft: (input) => invoke(IPC_CHANNELS.commentDraftSave, input),
  removeCommentDraft: (input) => invoke(IPC_CHANNELS.commentDraftRemove, input),
  resolveCommentSource: (sessionId, commentId) =>
    invoke(IPC_CHANNELS.commentSourceResolve, sessionId, commentId),
  resolveReturnedInput: (input) => invoke(IPC_CHANNELS.conversationReturnedInput, input),
  readProjectFile: (input) => invoke(IPC_CHANNELS.projectFileRead, input),
  readProjectImage: async (input) =>
    rpcResultSchema(projectImageSchema).parse(
      await invoke(IPC_CHANNELS.projectImageRead, projectImageReadInputSchema.parse(input)),
    ),
  cancelProjectPreviewRead: (requestId) => invoke(IPC_CHANNELS.projectPreviewCancel, requestId),
  revealLocalFile: async (input) =>
    rpcResultSchema(localFileRevealResultSchema).parse(
      await invoke(IPC_CHANNELS.localFileReveal, localFileRevealInputSchema.parse(input)),
    ),
  openLocalHtmlInBrowser: async (input) =>
    rpcResultSchema(localHtmlBrowserOpenResultSchema).parse(
      await invoke(IPC_CHANNELS.localHtmlBrowserOpen, localHtmlBrowserOpenInputSchema.parse(input)),
    ),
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
  listProjectDirectory: async (input) =>
    rpcResultSchema(projectDirectoryListResultSchema).parse(
      await invoke(IPC_CHANNELS.projectDirectoryList, projectDirectoryListInputSchema.parse(input)),
    ),
  readCodeTrail: async (input) =>
    rpcResultSchema(readCodeTrailResultSchema).parse(
      await invoke(IPC_CHANNELS.readCodeTrail, readCodeTrailInputSchema.parse(input)),
    ),
  listCodeReviewDecisions: async (input) =>
    rpcResultSchema(codeReviewDecisionsListResultSchema).parse(
      await invoke(
        IPC_CHANNELS.codeReviewDecisionsList,
        codeReviewDecisionsListInputSchema.parse(input),
      ),
    ),
  setCodeReviewDecision: async (input) =>
    rpcResultSchema(codeReviewDecisionSetResultSchema).parse(
      await invoke(
        IPC_CHANNELS.codeReviewDecisionSet,
        codeReviewDecisionSetInputSchema.parse(input),
      ),
    ),
  clearCodeReviewDecisions: async (input) =>
    rpcResultSchema(codeReviewDecisionsClearResultSchema).parse(
      await invoke(
        IPC_CHANNELS.codeReviewDecisionsClear,
        codeReviewDecisionsClearInputSchema.parse(input),
      ),
    ),
  rejectWorkspaceHunk: async (input) =>
    rpcResultSchema(workspaceHunkRejectResultSchema).parse(
      await invoke(IPC_CHANNELS.workspaceHunkReject, workspaceHunkRejectInputSchema.parse(input)),
    ),
  findWorkspaceSymbolDefinitions: async (input) =>
    rpcResultSchema(workspaceSymbolDefinitionsResultSchema).parse(
      await invoke(
        IPC_CHANNELS.workspaceSymbolDefinitions,
        workspaceSymbolDefinitionsInputSchema.parse(input),
      ),
    ),
  listInstalledEditors: async (input) =>
    rpcResultSchema(externalEditorListResultSchema).parse(
      await invoke(
        IPC_CHANNELS.externalEditorsList,
        externalEditorListInputSchema.parse(input === undefined ? {} : input),
      ),
    ),
  openInEditor: async (input) =>
    rpcResultSchema(externalEditorOpenResultSchema).parse(
      await invoke(IPC_CHANNELS.externalEditorOpen, externalEditorOpenInputSchema.parse(input)),
    ),
  onConversationChanged,
  getAppearanceSettings: () => invoke(IPC_CHANNELS.appearanceGet),
  updateAppearanceSettings: (input) => invoke(IPC_CHANNELS.appearanceUpdate, input),
  resetAppearanceSettings: (input) => invoke(IPC_CHANNELS.appearanceReset, input),
  onAppearanceSettingsChanged,
  getLocaleSettings: async () =>
    rpcResultSchema(localeSnapshotSchema).parse(await invoke(IPC_CHANNELS.localeGet)),
  updateLocaleSettings: async (input) =>
    rpcResultSchema(localeSnapshotSchema).parse(
      await invoke(IPC_CHANNELS.localeUpdate, localeUpdateInputSchema.parse(input)),
    ),
  onLocaleChanged,
  getProviderUsage: async (input) =>
    rpcResultSchema(providerUsageSnapshotSchema).parse(
      await invoke(IPC_CHANNELS.providerUsageGet, providerUsageReadInputSchema.parse(input)),
    ),
  refreshProviderUsage: async (input) =>
    rpcResultSchema(providerUsageSnapshotSchema).parse(
      await invoke(IPC_CHANNELS.providerUsageRefresh, providerUsageRefreshInputSchema.parse(input)),
    ),
  cancelProviderUsage: async (input) =>
    rpcResultSchema(providerUsageCancelResultSchema).parse(
      await invoke(IPC_CHANNELS.providerUsageCancel, providerUsageCancelInputSchema.parse(input)),
    ),
  listTerminals: async (input) =>
    rpcResultSchema(terminalListResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalList, terminalListInputSchema.parse(input)),
    ),
  createTerminal: async (input) =>
    rpcResultSchema(terminalSummarySchema).parse(
      await invoke(IPC_CHANNELS.terminalCreate, terminalCreateInputSchema.parse(input)),
    ),
  claimTerminalControl: async (input) =>
    rpcResultSchema(terminalClaimControlResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalClaimControl, terminalClaimControlInputSchema.parse(input)),
    ),
  subscribeTerminal: (input) => terminalPortClient.subscribeTerminal(input),
  unsubscribeTerminal: (input) => terminalPortClient.unsubscribeTerminal(input),
  ackTerminalOutput: (input) => terminalPortClient.ackTerminalOutput(input),
  releaseProjectTerminalViews: (input) => terminalPortClient.releaseProjectTerminalViews(input),
  writeTerminal: async (input) =>
    rpcResultSchema(terminalWriteResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalWrite, terminalWriteInputSchema.parse(input)),
    ),
  resizeTerminal: async (input) =>
    rpcResultSchema(terminalResizeResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalResize, terminalResizeInputSchema.parse(input)),
    ),
  closeTerminal: async (input) =>
    rpcResultSchema(terminalCloseResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalClose, terminalCloseInputSchema.parse(input)),
    ),
  readTerminalSnapshot: async (input) =>
    rpcResultSchema(terminalSnapshotResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalReadSnapshot, terminalSnapshotInputSchema.parse(input)),
    ),
  readRemoteTerminalView: async (input) =>
    rpcResultSchema(terminalRemoteViewResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalReadRemoteView, terminalRemoteViewInputSchema.parse(input)),
    ),
  getRemoteTerminalCapabilities: async () =>
    rpcResultSchema(remoteTerminalCapabilitiesSchema).parse(
      await invoke(IPC_CHANNELS.terminalRemoteCapabilities),
    ),
  readTerminalTail: async (input) =>
    rpcResultSchema(terminalTailReadResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalReadTail, terminalTailReadInputSchema.parse(input)),
    ),
  getSessionUsage: async (input) =>
    rpcResultSchema(sessionUsageSnapshotSchema).parse(
      await invoke(IPC_CHANNELS.conversationUsageGet, sessionUsageGetInputSchema.parse(input)),
    ),
  respondLoopBreaker: async (input) =>
    rpcResultSchema(loopBreakerActionResultSchema).parse(
      await invoke(
        IPC_CHANNELS.conversationBreakerRespond,
        loopBreakerActionInputSchema.parse(input),
      ),
    ),
  listProjectScripts: async (input) =>
    rpcResultSchema(projectScriptsListResultSchema).parse(
      await invoke(IPC_CHANNELS.projectScriptsList, projectScriptsListInputSchema.parse(input)),
    ),
  saveProjectScript: async (input) =>
    rpcResultSchema(projectScriptSchema).parse(
      await invoke(IPC_CHANNELS.projectScriptSave, projectScriptSaveInputSchema.parse(input)),
    ),
  deleteProjectScript: async (input) =>
    rpcResultSchema(projectScriptDeleteResultSchema).parse(
      await invoke(IPC_CHANNELS.projectScriptDelete, projectScriptDeleteInputSchema.parse(input)),
    ),
  reorderProjectScripts: async (input) =>
    rpcResultSchema(projectScriptsListResultSchema).parse(
      await invoke(IPC_CHANNELS.projectScriptReorder, projectScriptReorderInputSchema.parse(input)),
    ),
  previewPackageJsonScripts: async (input) =>
    rpcResultSchema(projectScriptPackageJsonPreviewResultSchema).parse(
      await invoke(
        IPC_CHANNELS.projectScriptsPreviewPackageJson,
        projectScriptPackageJsonPreviewInputSchema.parse(input),
      ),
    ),
  runProjectScript: async (input) =>
    rpcResultSchema(projectScriptRunResultSchema).parse(
      await invoke(IPC_CHANNELS.projectScriptRun, projectScriptRunInputSchema.parse(input)),
    ),
  consumeTerminalLastExitNotice: async () =>
    rpcResultSchema(terminalLastExitNoticeResultSchema).parse(
      await invoke(IPC_CHANNELS.terminalLastExitNotice),
    ),
  onTerminalOutput,
  onTerminalState,
  resolveWorkspaceSearchHit: async (input) =>
    rpcResultSchema(workspaceSearchResolutionSchema).parse(
      await invoke(
        IPC_CHANNELS.workspaceSearchResolve,
        workspaceSearchResolveInputSchema.parse(input),
      ),
    ),
  searchWorkspace: async (input) =>
    rpcResultSchema(workspaceSearchResultSchema).parse(
      await invoke(IPC_CHANNELS.workspaceSearch, workspaceSearchInputSchema.parse(input)),
    ),
  searchWorkspaceFiles: async (input) =>
    rpcResultSchema(workspaceFileSearchResultSchema).parse(
      await invoke(IPC_CHANNELS.workspaceSearchFiles, workspaceFileSearchInputSchema.parse(input)),
    ),
  searchConversationMentions: async (input) =>
    rpcResultSchema(conversationMentionSearchResultSchema).parse(
      await invoke(
        IPC_CHANNELS.workspaceSearchConversations,
        conversationMentionSearchInputSchema.parse(input),
      ),
    ),
  readConversationMentionPreview: async (input) =>
    rpcResultSchema(conversationMentionPreviewResultSchema).parse(
      await invoke(
        IPC_CHANNELS.workspacePreviewConversationMention,
        conversationMentionPreviewInputSchema.parse(input),
      ),
    ),
  getRemoteControlStatus: async () =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(IPC_CHANNELS.remoteControlGetStatus),
    ),
  onRemoteControlChanged,
  onRemoteHostCatalogChanged,
  saveRemoteRelaySettings: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlSaveRelay,
        remoteRelaySettingsInputSchema.parse(input),
      ),
    ),
  clearRemoteRelaySettings: async () =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(IPC_CHANNELS.remoteControlClearRelay),
    ),
  setRemoteHostEnabled: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlSetHostEnabled,
        remoteControlHostEnabledInputSchema.parse(input),
      ),
    ),
  setRemoteTerminalAccess: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlSetTerminalAccess,
        remoteControlTerminalAccessInputSchema.parse(input),
      ),
    ),
  startRemotePairing: async () =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(IPC_CHANNELS.remoteControlStartPairing),
    ),
  cancelRemotePairing: async () =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(IPC_CHANNELS.remoteControlCancelPairing),
    ),
  confirmRemotePairingSas: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlConfirmPairingSas,
        remoteControlSasConfirmInputSchema.parse(input),
      ),
    ),
  disconnectRemoteClient: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlDisconnectClient,
        remoteControlDeviceIdInputSchema.parse(input),
      ),
    ),
  revokeRemoteClient: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlRevokeClient,
        remoteControlDeviceIdInputSchema.parse(input),
      ),
    ),
  pairWithRemoteHost: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlPairWithHost,
        remoteControlPairWithHostInputSchema.parse(input),
      ),
    ),
  cancelRemoteClientPairing: async () =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(IPC_CHANNELS.remoteControlCancelClientPairing),
    ),
  disconnectRemoteHost: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlDisconnectHost,
        remoteControlDeviceIdInputSchema.parse(input),
      ),
    ),
  removeRemoteHost: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlRemoveHost,
        remoteControlDeviceIdInputSchema.parse(input),
      ),
    ),
  activateRemoteHost: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlActivateHost,
        remoteControlActivateHostInputSchema.parse(input),
      ),
    ),
  setRemoteSidebarOrder: async (input) =>
    rpcResultSchema(remoteControlStatusSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlSetSidebarOrder,
        remoteControlSidebarOrderInputSchema.parse(input),
      ),
    ),
  readRemoteHostCatalog: async (input) =>
    rpcResultSchema(remoteHostCatalogSnapshotSchema).parse(
      await invoke(
        IPC_CHANNELS.remoteControlReadHostCatalog,
        remoteControlDeviceIdInputSchema.parse(input),
      ),
    ),
  localTelemetry: {
    getStatus: async () =>
      rpcResultSchema(localTelemetryStatusSchema).parse(
        await invoke(IPC_CHANNELS.localTelemetryStatus),
      ),
    getState: async () =>
      rpcResultSchema(localTelemetryStateSnapshotSchema).parse(
        await invoke(IPC_CHANNELS.localTelemetryGetState),
      ),
    onCapturePrompt: onLocalTelemetryCapturePrompt,
    onAnalysisEvent: onLocalTelemetryAnalysisEvent,
    prepareCapture: async (input) =>
      rpcResultSchema(localTelemetryPrepareCaptureResultSchema).parse(
        await invoke(
          IPC_CHANNELS.localTelemetryPrepareCapture,
          localTelemetryPrepareCaptureInputSchema.parse(input),
        ),
      ),
    triggerCapture: async () =>
      rpcResultSchema(localTelemetryTriggerResultSchema).parse(
        await invoke(IPC_CHANNELS.localTelemetryTriggerCapture),
      ),
    openSnapshotsFolder: async () =>
      rpcResultSchema(localTelemetryOpenFolderResultSchema).parse(
        await invoke(IPC_CHANNELS.localTelemetryOpenFolder),
      ),
    saveSnapshot: async (input) =>
      rpcResultSchema(localTelemetrySaveResultSchema).parse(
        await invoke(IPC_CHANNELS.localTelemetrySave, localTelemetrySaveInputSchema.parse(input)),
      ),
    cancelCapture: async (input) =>
      rpcResultSchema(localTelemetryCancelResultSchema).parse(
        await invoke(
          IPC_CHANNELS.localTelemetryCancel,
          localTelemetryCancelInputSchema.parse(input),
        ),
      ),
    revealPath: async (input) =>
      rpcResultSchema(localTelemetryRevealResultSchema).parse(
        await invoke(
          IPC_CHANNELS.localTelemetryReveal,
          localTelemetryRevealInputSchema.parse(input),
        ),
      ),
  },
}

contextBridge.exposeInMainWorld('pact', bridge)
