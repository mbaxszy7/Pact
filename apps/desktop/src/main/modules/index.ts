import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import type { MacSigningKind } from '../application-identity'
import type { MediaPreviewGrantRegistry } from '../media-preview-grant-registry'
import type { RendererTrust } from '../renderer-trust'
import type { UtilityProcessClient } from '../utility-process/client'
import type { AppearanceController } from './appearance/controller'
import type { LocalTelemetryController } from './local-telemetry/controller'
import type { LocaleController } from './locale/controller'
import type { NativePresence } from './native-presence'

import { registerAppearanceIpcHandlers } from './appearance/ipc'
import { registerCodeIntelligenceIpc } from './code-intelligence/ipc'
import { registerConversationIpcHandlers } from './conversation/ipc'
import { registerFoundationIpcHandlers } from './foundation/ipc'
import { registerKeybindingsIpcHandlers } from './keybindings/ipc'
import { registerLocalTelemetryIpcHandlers } from './local-telemetry/ipc'
import { registerLocaleIpcHandlers } from './locale/ipc'
import {
  createNativeLastExitNoticeStore,
  type NativeLastExitNoticeStore,
} from './native-last-exit-notice'
import { registerProviderUsageIpcHandlers } from './provider-usage/ipc'
import { ActiveHostRouter } from './remote-client/active-host-router'
import { registerRemoteControlIpcHandlers } from './remote-host/ipc'
import { RemoteHostService } from './remote-host/remote-host-service'
import { createRuntimePreparationController } from './runtime-preparation/controller'
import { registerRuntimePreparationIpcHandlers } from './runtime-preparation/ipc'
import { registerSearchIpcHandlers } from './search/ipc'
import { SessionNotificationController } from './session-notifications/controller'
import { registerSessionNotificationIpcHandlers } from './session-notifications/ipc'
import { registerSettingsIpcHandlers } from './settings/ipc'
import { registerTerminalIpcHandlers } from './terminal/ipc'
import {
  createExternalEditorLauncher,
  NativeLaunchSlot,
} from './workspace/external-editor-launcher'
import { createLocalOnlyWorkspaceClient, registerWorkspaceIpcHandlers } from './workspace/ipc'
import { createLocalFileRevealer } from './workspace/local-file-reveal'
import { createLocalHtmlBrowserOpener } from './workspace/local-html-browser'
import { createProjectCatalogController } from './workspace/project-catalog-controller'

export function registerDesktopModules(
  trust: RendererTrust,
  utilityClient: UtilityProcessClient,
  appearance: AppearanceController,
  nativePresence?: NativePresence,
  recordDiagnostic?: (event: DiagnosticEvent) => void,
  lastExitNotice: NativeLastExitNoticeStore = createNativeLastExitNoticeStore(':memory:'),
  locale?: LocaleController,
  userDataDir?: string,
  macSigning?: MacSigningKind,
  localTelemetry?: LocalTelemetryController,
  mediaPreviewGrants?: MediaPreviewGrantRegistry,
  skillDataDir = userDataDir,
): () => void {
  const getLocale = (): 'en' | 'zh-Hans' => locale?.getEffectiveLocale() ?? 'en'
  const nativeLaunchSlot = new NativeLaunchSlot()
  const projectCatalog = createProjectCatalogController(
    utilityClient,
    undefined,
    getLocale,
    nativeLaunchSlot,
  )
  const externalEditors = createExternalEditorLauncher(utilityClient, {
    launchSlot: nativeLaunchSlot,
  })
  let codeIpc: ReturnType<typeof registerCodeIntelligenceIpc> | undefined
  let conversationRef: ReturnType<typeof registerConversationIpcHandlers> | undefined
  const remoteHostService = userDataDir
    ? new RemoteHostService({
        userDataDir,
        macSigning,
        utilityClient,
        onRemoteInterestsChanged: (sessionIds) =>
          conversationRef?.setRemoteInterests(sessionIds) ??
          Promise.resolve({ ok: true, value: { ready: true } }),
      })
    : undefined
  const activeHostRouter = remoteHostService
    ? new ActiveHostRouter(utilityClient, remoteHostService, {
        onWorkspaceSwitched: () => {
          codeIpc?.reset()
          conversationRef?.clearWindowInterests()
        },
        onInterestsResyncNeeded: () => {
          void conversationRef?.resyncInterests()
        },
        onRemoteMediaInvalidated: () => {
          mediaPreviewGrants?.revokeAllRemote()
        },
        ...(recordDiagnostic ? { recordDiagnostic } : {}),
      })
    : undefined
  const workspaceClient = activeHostRouter
    ? activeHostRouter.createRoutedWorkspaceClient()
    : createLocalOnlyWorkspaceClient(utilityClient)
  nativePresence?.setRemoteSessionResolver(
    activeHostRouter ? (input) => workspaceClient.resolveNativeSession(input) : undefined,
  )
  const runtimePreparation = createRuntimePreparationController(
    workspaceClient,
    undefined,
    undefined,
    getLocale,
    utilityClient,
  )
  const conversation = registerConversationIpcHandlers(trust, workspaceClient, getLocale, {
    localUtilityClient: utilityClient,
    skillDataDir,
    isRemoteActive: () => activeHostRouter?.isRemoteActive() ?? false,
    getRemoteSyncEpoch: () => activeHostRouter?.getRemoteInterestSyncEpoch(),
  })
  conversationRef = conversation
  const sessionNotifications = nativePresence
    ? new SessionNotificationController(
        trust,
        utilityClient,
        nativePresence,
        conversation.isSessionVisible,
        {
          subscribeVisibilityChanges: conversation.subscribeVisibilityChanges,
          ...(recordDiagnostic ? { recordDiagnostic } : {}),
          getLocale,
        },
      )
    : undefined
  codeIpc = registerCodeIntelligenceIpc(
    trust,
    workspaceClient,
    utilityClient,
    () => activeHostRouter?.isRemoteActive() ?? false,
    () => activeHostRouter?.getWorkspaceActivationEpoch() ?? 0,
    () => activeHostRouter?.getRemoteInterestSyncEpoch(),
  )
  const disposers = [
    codeIpc.dispose,
    registerFoundationIpcHandlers(trust, utilityClient),
    registerAppearanceIpcHandlers(trust, appearance),
    registerKeybindingsIpcHandlers(trust, utilityClient),
    ...(locale ? [registerLocaleIpcHandlers(trust, locale)] : []),
    conversation,
    ...(remoteHostService
      ? [registerRemoteControlIpcHandlers(trust, remoteHostService, activeHostRouter)]
      : []),
    ...(sessionNotifications
      ? [registerSessionNotificationIpcHandlers(trust, sessionNotifications)]
      : []),
    registerRuntimePreparationIpcHandlers(trust, runtimePreparation),
    registerProviderUsageIpcHandlers(trust, workspaceClient, utilityClient),
    registerSettingsIpcHandlers(trust, utilityClient),
    registerSearchIpcHandlers(
      trust,
      workspaceClient,
      utilityClient,
      () => activeHostRouter?.isRemoteActive() ?? false,
    ),
    registerTerminalIpcHandlers(trust, utilityClient, lastExitNotice, {
      workspaceClient,
      isRemoteActive: () => activeHostRouter?.isRemoteActive() ?? false,
    }),
    registerWorkspaceIpcHandlers(trust, workspaceClient, projectCatalog, externalEditors, {
      remoteRoutingEnabled: Boolean(activeHostRouter),
      isRemoteActive: () => activeHostRouter?.isRemoteActive() ?? false,
      getWorkspaceActivationEpoch: () => activeHostRouter?.getWorkspaceActivationEpoch(),
      getActiveRemoteHostId: () => activeHostRouter?.getActiveHostId() ?? null,
      getRemoteSyncEpoch: () => activeHostRouter?.getRemoteInterestSyncEpoch(),
      readRemoteProjectImageChunk: activeHostRouter
        ? (hostId, syncEpoch, input, signal) =>
            activeHostRouter.readRemoteProjectImageChunk(hostId, syncEpoch, input, signal)
        : undefined,
      mediaPreviewGrants,
      localFileRevealer: createLocalFileRevealer(utilityClient, {
        launchSlot: nativeLaunchSlot,
        isRemoteActive: () => activeHostRouter?.isRemoteActive() ?? false,
      }),
      localHtmlBrowserOpener: createLocalHtmlBrowserOpener(utilityClient, {
        launchSlot: nativeLaunchSlot,
        isRemoteActive: () => activeHostRouter?.isRemoteActive() ?? false,
      }),
    }),
    registerLocalTelemetryIpcHandlers(trust, localTelemetry),
  ]

  return () => {
    nativePresence?.setRemoteSessionResolver(undefined)
    for (const dispose of disposers.toReversed()) dispose()
    activeHostRouter?.dispose()
    remoteHostService?.dispose()
    sessionNotifications?.dispose()
  }
}
