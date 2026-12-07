import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import type { RendererTrust } from '../renderer-trust'
import type { UtilityProcessClient } from '../utility-process/client'
import type { AppearanceController } from './appearance/controller'
import type { LocaleController } from './locale/controller'
import type { NativePresence } from './native-presence'

import { registerAppearanceIpcHandlers } from './appearance/ipc'
import { registerConversationIpcHandlers } from './conversation/ipc'
import { registerFoundationIpcHandlers } from './foundation/ipc'
import { registerLocaleIpcHandlers } from './locale/ipc'
import {
  createNativeLastExitNoticeStore,
  type NativeLastExitNoticeStore,
} from './native-last-exit-notice'
import { registerProviderUsageIpcHandlers } from './provider-usage/ipc'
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
import { registerWorkspaceIpcHandlers } from './workspace/ipc'
import { createProjectCatalogController } from './workspace/project-catalog-controller'

export function registerDesktopModules(
  trust: RendererTrust,
  utilityClient: UtilityProcessClient,
  appearance: AppearanceController,
  nativePresence?: NativePresence,
  recordDiagnostic?: (event: DiagnosticEvent) => void,
  lastExitNotice: NativeLastExitNoticeStore = createNativeLastExitNoticeStore(':memory:'),
  locale?: LocaleController,
): () => void {
  const getLocale = (): 'en' | 'zh-Hans' => locale?.getEffectiveLocale() ?? 'en'
  const runtimePreparation = createRuntimePreparationController(
    utilityClient,
    undefined,
    undefined,
    getLocale,
  )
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
  const conversation = registerConversationIpcHandlers(trust, utilityClient, getLocale)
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
  const disposers = [
    registerFoundationIpcHandlers(trust, utilityClient),
    registerAppearanceIpcHandlers(trust, appearance),
    ...(locale ? [registerLocaleIpcHandlers(trust, locale)] : []),
    conversation,
    ...(sessionNotifications
      ? [registerSessionNotificationIpcHandlers(trust, sessionNotifications)]
      : []),
    registerRuntimePreparationIpcHandlers(trust, runtimePreparation),
    registerProviderUsageIpcHandlers(trust, utilityClient),
    registerSettingsIpcHandlers(trust, utilityClient),
    registerSearchIpcHandlers(trust, utilityClient),
    registerTerminalIpcHandlers(trust, utilityClient, lastExitNotice),
    registerWorkspaceIpcHandlers(trust, utilityClient, projectCatalog, externalEditors),
  ]

  return () => {
    for (const dispose of disposers.toReversed()) dispose()
    sessionNotifications?.dispose()
  }
}
