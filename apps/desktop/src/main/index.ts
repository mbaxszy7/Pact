import { optimizer } from '@electron-toolkit/utils'
import { app, BrowserWindow, dialog, nativeTheme, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import {
  IPC_CHANNELS,
  openSettingsRequestSchema,
  type RuntimeStartupFailure,
} from '@pact/contracts'
import { createNativeTranslator } from '@pact/i18n/native'
import {
  hasLogicalIpcFixtureNonce,
  LogicalIpcWorkerTraffic,
} from '@pact/shared/logical-ipc-traffic'

import type { LocalTelemetryController } from './modules/local-telemetry/controller'

import macIcon from '../../build/icon-mac.png?asset'
import { registerAppProtocol } from './app-protocol'
import {
  resolveApplicationIdentity,
  resolveNativeApplicationIdentity,
} from './application-identity'
import { MediaPreviewGrantRegistry } from './media-preview-grant-registry'
import { registerDesktopModules } from './modules'
import { ApplicationUpdates } from './modules/app-updates'
import {
  createAppearanceController,
  type AppearanceController,
} from './modules/appearance/controller'
import { ApplicationMenu } from './modules/application-menu'
import { DiagnosticLogs } from './modules/diagnostics'
import { loadLocalTelemetryConfig } from './modules/local-telemetry/config'
import { createLocaleController, type LocaleController } from './modules/locale/controller'
import {
  createNativeLastExitNoticeStore,
  type NativeLastExitNoticeStore,
} from './modules/native-last-exit-notice'
import {
  developmentNativeInvocation,
  NativePresence,
  nativeLaunchData,
} from './modules/native-presence'
import {
  completePackagedSmoke,
  completePackagedProductionPathProbe,
  configurePackageSmokeUserData,
  isPackageSmoke,
  observePackagedPageLoad,
} from './package-smoke'
import { readProductIdentity } from './product-identity'
import { createRendererTrust } from './renderer-trust'
import { createUtilityProcessClient } from './utility-process/client'
import { configureApplicationProfile, resolveRuntimePaths } from './utility-process/runtime-paths'
import { createMainWindow } from './window'

const utilityClient = createUtilityProcessClient()
const rendererTrust = createRendererTrust({
  isPackaged: app.isPackaged,
  ...(process.env.ELECTRON_RENDERER_URL ? { rendererUrl: process.env.ELECTRON_RENDERER_URL } : {}),
})
let removeDesktopModules: (() => void) | undefined
let appearanceSettings: AppearanceController
let localeSettings: LocaleController | undefined
let unsubscribeLocaleShell: (() => void) | undefined
let diagnostics: DiagnosticLogs | undefined
let localTelemetry: LocalTelemetryController | undefined
let lastExitNotice: NativeLastExitNoticeStore | undefined
let applicationMenu: ApplicationMenu | undefined
let applicationUpdates: ApplicationUpdates | undefined
let nativePresence: NativePresence | undefined
let mediaPreviewGrants: MediaPreviewGrantRegistry | undefined
let startupFailureShown = false

function createPactWindow(): BrowserWindow {
  let pageLoad: Promise<void> | undefined
  const window = createMainWindow({
    show: !isPackageSmoke(),
    appearance: appearanceSettings.getWindowAppearance(),
    trust: rendererTrust,
    getLocale: () => localeSettings?.getEffectiveLocale() ?? 'en',
    onBeforeLoad: (createdWindow, presentation) => {
      nativePresence?.attachWindow(createdWindow, presentation)
      applicationMenu?.attachWindow(createdWindow)
      appearanceSettings.attachWindow(createdWindow)
      createdWindow.webContents.on('render-process-gone', (_event, details) => {
        diagnostics?.record({
          operation: 'renderer',
          phase: 'failed',
          level: 'error',
          code: 'RENDERER_CRASH',
          exitCode: details.exitCode,
        })
      })
      if (isPackageSmoke()) pageLoad = observePackagedPageLoad(createdWindow)
    },
  })

  if (isPackageSmoke()) {
    if (!pageLoad)
      throw new Error('Package smoke page observer was not installed before navigation.')
    if (!localeSettings) throw new Error('Package smoke locale controller was not initialized.')
    void completePackagedSmoke(
      window,
      pageLoad,
      utilityClient,
      appearanceSettings,
      localeSettings,
    ).catch((error: unknown) => {
      console.error('PACT_PACKAGE_SMOKE:FAIL', error)
      utilityClient.dispose()
      app.exit(1)
    })
  }

  return window
}

async function bootstrap(): Promise<void> {
  const identity = resolveApplicationIdentity()
  const productIdentity = readProductIdentity(identity)
  app.setName(identity.name)
  configureApplicationProfile(identity)
  configurePackageSmokeUserData()
  const nativeIdentity = resolveNativeApplicationIdentity(identity)
  const developmentLaunch = developmentNativeInvocation(nativeIdentity, process.argv)
  if (developmentLaunch === 'rejected') {
    app.exit(0)
    return
  }
  const launch = nativeLaunchData(nativeIdentity, process.argv)
  if (!app.requestSingleInstanceLock(launch ?? {})) {
    app.exit(0)
    return
  }
  // A taskbar entry can activate a live development server, never cold-start an old build.
  if (developmentLaunch === 'matching') {
    app.releaseSingleInstanceLock()
    app.exit(0)
    return
  }
  nativePresence = new NativePresence(
    nativeIdentity,
    utilityClient,
    rendererTrust,
    createPactWindow,
    launch,
    !isPackageSmoke(),
  )
  await app.whenReady()
  if (quitting) return
  localeSettings = createLocaleController(utilityClient, {
    isPackaged: app.isPackaged,
    getPreferredSystemLanguages: () => app.getPreferredSystemLanguages?.() ?? [],
    env: process.env,
  })
  nativePresence.setLocale(localeSettings.getEffectiveLocale())
  if (process.platform === 'win32') app.setAppUserModelId(nativeIdentity.appId)
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(macIcon)
  if (completePackagedProductionPathProbe()) return
  mediaPreviewGrants = new MediaPreviewGrantRegistry()
  registerAppProtocol(join(__dirname, '../renderer'), mediaPreviewGrants)
  const paths = resolveRuntimePaths()
  let traffic: LogicalIpcWorkerTraffic | undefined
  if (
    !app.isPackaged &&
    hasLogicalIpcFixtureNonce(process.env) &&
    process.env.PACT_E2E_ROOT &&
    paths.databaseFile !== ':memory:'
  ) {
    try {
      if (realpathSync(dirname(paths.databaseFile)) === realpathSync(process.env.PACT_E2E_ROOT))
        traffic = new LogicalIpcWorkerTraffic(
          ['main-utility', 'main-directory', 'main-diagnostic-log'],
          randomUUID(),
        )
    } catch {
      /* An unproved fixture stays disabled and cannot satisfy the measurement gate. */
    }
  }
  const exclusiveDiagnosticsDirectory =
    paths.databaseFile !== ':memory:' &&
    !process.env.PACT_E2E_ROOT &&
    (app.isPackaged || process.env.NODE_ENV !== 'test')
  const dataDir =
    paths.databaseFile === ':memory:'
      ? dirname(paths.workspaceStorageRoot)
      : dirname(paths.databaseFile)
  const logsDirectory = join(dataDir, 'logs', app.isPackaged ? 'production' : 'development')
  diagnostics = new DiagnosticLogs(
    logsDirectory,
    rendererTrust,
    traffic?.collector('main-utility'),
    traffic?.collector('main-diagnostic-log'),
    { exclusiveDirectory: exclusiveDiagnosticsDirectory },
  )
  const localTelemetryConfig = loadLocalTelemetryConfig(dataDir)
  if (localTelemetryConfig) {
    const { LocalTelemetryController } = await import('./modules/local-telemetry/controller')
    if (quitting) return
    localTelemetry = new LocalTelemetryController({
      config: localTelemetryConfig,
      logsDir: logsDirectory,
      databaseFile: paths.databaseFile,
      appVersion: diagnostics.identity.appVersion,
      getSessionState: (sessionId) =>
        utilityClient.getLocalTelemetrySessionState?.({ sessionId }) ??
        Promise.resolve({
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Local telemetry query is unavailable.' },
        }),
      resolveAnalysisExecutable: async (agentId) => {
        // Always invoke disk-fingerprint-verified scoped readiness (never trust unverified cachedOnly).
        const discovered = await utilityClient.getRuntimePreparation({
          agentIds: [agentId],
          scopeAgents: [agentId],
        })
        if (!discovered.ok) {
          return {
            ok: false as const,
            reason: 'unavailable' as const,
            detail: 'Analysis CLI readiness service is unavailable.',
          }
        }
        const cli = discovered.value.agents.find((entry) => entry.agentId === agentId)
        if (!cli || cli.enabled === false) {
          return {
            ok: false as const,
            reason: 'disabled' as const,
            detail: 'Analysis CLI is disabled in Settings.',
          }
        }
        if (cli.state !== 'ready' || cli.stale || !cli.executablePath) {
          return {
            ok: false as const,
            reason: 'not_ready' as const,
            detail: `Analysis CLI is not ready (${cli.state}).`,
          }
        }
        return { ok: true as const, executablePath: cli.executablePath }
      },
      getTargetWindow: () => {
        const focused = BrowserWindow.getFocusedWindow()
        if (focused && !focused.isDestroyed()) {
          for (const trusted of rendererTrust.trustedWindows()) {
            if (trusted.webContents === focused.webContents) return focused
          }
        }
        for (const trusted of rendererTrust.trustedWindows()) {
          const matched = BrowserWindow.getAllWindows().find(
            (candidate) =>
              !candidate.isDestroyed() && candidate.webContents === trusted.webContents,
          )
          if (matched) return matched
        }
        return undefined
      },
      sendToWindow: (window, channel, payload) => {
        if (window.isDestroyed() || window.webContents.isDestroyed()) return
        for (const trusted of rendererTrust.trustedWindows()) {
          if (Object.is(trusted.webContents, window.webContents)) {
            trusted.webContents.send(channel, payload)
            return
          }
        }
      },
      broadcastToWindows: (channel, payload) => {
        for (const trusted of rendererTrust.trustedWindows()) {
          trusted.webContents.send(channel, payload)
        }
      },
      recordDiagnostic: (event) => diagnostics?.record(event),
    })
  }
  lastExitNotice = createNativeLastExitNoticeStore(paths.databaseFile)
  utilityClient.start({
    ...paths,
    localTelemetryEnabled: Boolean(localTelemetry),
    diagnostics,
    onExit: () => {
      if (!quitting && lastExitNotice) {
        const openCount = utilityClient.trackedOpenTerminalCount?.() ?? 0
        if (openCount > 0) {
          void lastExitNotice.record('utility_exited_unconfirmed', openCount).catch(() => undefined)
        }
      }
      if (quitting) void finishQuit()
    },
    ...(traffic ? { traffic } : {}),
    onStartupFailed: (failure: RuntimeStartupFailure) => {
      if (startupFailureShown) return
      startupFailureShown = true
      const { t } = createNativeTranslator(localeSettings?.getEffectiveLocale() ?? 'en')
      const messages = {
        DATABASE_IN_USE: t('native.dialog.startup_failed.database_in_use'),
        DATABASE_INCOMPATIBLE:
          failure.reason === 'newer-migration-history'
            ? t('native.dialog.startup_failed.database_incompatible_newer')
            : t('native.dialog.startup_failed.database_incompatible'),
        DATABASE_BACKUP_FAILED: t('native.dialog.startup_failed.database_backup_failed'),
        DATABASE_MIGRATION_FAILED: t('native.dialog.startup_failed.database_migration_failed'),
        DATABASE_STORAGE_FAILED: t('native.dialog.startup_failed.database_storage_failed'),
      }
      const canReveal =
        isAbsolute(failure.dataFilePath) &&
        paths.databaseFile !== ':memory:' &&
        resolve(failure.dataFilePath) === resolve(paths.databaseFile)
      void dialog
        .showMessageBox({
          type: 'error',
          title: t('native.dialog.startup_failed.title', {
            productName: productIdentity.productName,
          }),
          message:
            failure.stage === 'runtime'
              ? t('native.dialog.startup_failed.runtime')
              : messages[failure.code],
          detail: failure.partialBackupFilePath
            ? t('native.dialog.startup_failed.detail_partial_backup')
            : failure.backupFilePath
              ? t('native.dialog.startup_failed.detail_backup')
              : t('native.dialog.startup_failed.detail_safe'),
          buttons: canReveal
            ? [
                t('native.dialog.startup_failed.open_data_folder'),
                t('native.dialog.startup_failed.quit'),
              ]
            : [t('native.dialog.startup_failed.quit')],
          defaultId: canReveal ? 1 : 0,
          cancelId: canReveal ? 1 : 0,
          noLink: true,
        })
        .then((result) => {
          if (canReveal && result.response === 0)
            shell.showItemInFolder(dirname(failure.dataFilePath))
          app.quit()
          return undefined
        })
        .catch(() => app.quit())
    },
  })
  applicationUpdates = new ApplicationUpdates(utilityClient, identity, rendererTrust, () =>
    nativePresence?.show(),
  )
  applicationMenu = new ApplicationMenu(
    rendererTrust,
    (locale) => diagnostics!.createMenuItem(locale, localTelemetry?.createMenuItems(locale)),
    () => applicationUpdates?.openFromMenu(),
    () => {
      nativePresence?.show()
      const focused = BrowserWindow.getFocusedWindow()
      const windows = [...rendererTrust.trustedWindows()]
      const target = windows.find((window) => window.webContents === focused?.webContents)
      const request = openSettingsRequestSchema.parse({ page: 'appearance' })
      for (const window of target ? [target] : windows) {
        window.webContents.send(IPC_CHANNELS.appOpenSettings, request)
      }
    },
    localeSettings.getEffectiveLocale(),
  )
  unsubscribeLocaleShell = localeSettings.subscribe((snapshot) => {
    applicationMenu?.setLocale(snapshot.effective.locale)
    nativePresence?.setLocale(snapshot.effective.locale)
  })
  appearanceSettings = createAppearanceController(utilityClient, nativeTheme)
  if (!nativePresence) throw new Error('Pact native presence was not initialized.')
  removeDesktopModules = registerDesktopModules(
    rendererTrust,
    utilityClient,
    appearanceSettings,
    nativePresence,
    (event) => diagnostics?.record(event),
    lastExitNotice,
    localeSettings,
    app.getPath('userData'),
    identity.macSigning,
    localTelemetry,
    mediaPreviewGrants,
    paths.databaseFile === ':memory:' ? paths.workspaceStorageRoot : dataDir,
  )

  app.on('browser-window-created', (_, window) => {
    // The toolkit otherwise swallows Mod+- and, in packaged builds, even Mod+Shift+R.
    if (!app.isPackaged) {
      optimizer.watchWindowShortcuts(window, { zoom: true })
      return
    }
    window.webContents.on('before-input-event', (event, input) => {
      if (
        input.type === 'keyDown' &&
        input.code === 'KeyI' &&
        ((input.alt && input.meta) || (input.control && input.shift))
      ) {
        event.preventDefault()
      }
    })
  })

  // Cold module loading precedes the ordinary RPC deadline. Never commit a
  // native window type until the authoritative Appearance read succeeds.
  /* oxlint-disable no-await-in-loop -- Startup attempts are serial and require an explicit user Retry. */
  for (;;) {
    await quitApproval
    if (quitting) return
    const ready = await utilityClient.waitUntilReady()
    if (startupFailureShown) return
    const [appearance, localeResult] = ready.ok
      ? await Promise.all([appearanceSettings.refresh(), localeSettings.refresh()])
      : [ready, ready]
    if (ready.ok && !localeResult.ok) {
      diagnostics.record({
        operation: 'app',
        phase: 'failed',
        level: 'warn',
        code: localeResult.error.code,
      })
    }
    await quitApproval
    if (quitting) return
    if (appearance.ok) {
      void applicationUpdates.start()
      createPactWindow()
      nativePresence.start()
      return
    }
    diagnostics.record({
      operation: 'app',
      phase: 'failed',
      level: 'error',
      code: appearance.error.code,
    })
    if (isPackageSmoke()) throw new Error('Package smoke could not load startup Appearance.')
    if (!(await nativePresence.recoverStartup())) return
  }
  /* oxlint-enable no-await-in-loop */
}

void bootstrap().catch(() => {
  diagnostics?.record({ operation: 'app', phase: 'failed', level: 'error', code: 'INTERNAL' })
  console.error('Failed to start Pact.')
  app.exit(1)
})

let quitting = false
let quitReady = false
let quitApproval: Promise<void> | undefined
let quitNoticeTask: Promise<void> | undefined
let quitCompletion: Promise<void> | undefined
function finishQuit(): Promise<void> {
  quitCompletion ??= (async () => {
    const settlement = utilityClient.settlement()
    if (localTelemetry) await localTelemetry.waitForShutdown(5_000).catch(() => undefined)
    await settlement
    if (quitNoticeTask) await quitNoticeTask.catch(() => undefined)
    try {
      await diagnostics?.close()
    } catch {
      console.error('Pact could not close its diagnostics.')
    }
    nativePresence?.dispose()
    quitReady = true
    app.quit()
  })()
  return quitCompletion
}
// will-quit follows Electron's document shutdown. Keep named handlers available
// for late Renderer cleanup instead of treating native window closure as an IPC drain.
app.once('will-quit', () => {
  unsubscribeLocaleShell?.()
  localTelemetry?.dispose()
  applicationUpdates?.dispose()
  applicationMenu?.dispose()
  removeDesktopModules?.()
  mediaPreviewGrants?.dispose()
  localeSettings?.dispose()
  appearanceSettings?.dispose()
})
app.on('before-quit', (event) => {
  if (quitReady) return
  event.preventDefault()
  if (quitting) return
  if (startupFailureShown) {
    quitting = true
    utilityClient.dispose()
    if (!utilityClient.isRunning()) void finishQuit()
    return
  }
  if (quitApproval) {
    nativePresence?.show()
    return
  }
  quitApproval = (async () => {
    const accepted = await (nativePresence?.requestQuit() ?? Promise.resolve(true))
    if (!accepted) return
    quitting = true
    localTelemetry?.beginShutdown()
    applicationUpdates?.stop()
    const openCount = utilityClient.trackedOpenTerminalCount?.() ?? 0
    const noticeTask = (async () => {
      const result = await utilityClient.shutdown()
      if (!result.ok) console.error('Pact shutdown was not acknowledged:', result.error.code)
      let noticeWriteFailed = false
      if (result.ok && result.value.unconfirmedTerminals && result.value.unconfirmedTerminals > 0) {
        const recorded = await (
          lastExitNotice?.record('worker_cleanup_failed', result.value.unconfirmedTerminals) ??
          Promise.resolve(true)
        ).catch(() => false)
        noticeWriteFailed = !recorded
      } else if (!result.ok && openCount > 0) {
        const reason =
          result.error.code === 'TIMEOUT' ? 'shutdown_timeout' : 'utility_exited_unconfirmed'
        const recorded = await (
          lastExitNotice?.record(reason, openCount) ?? Promise.resolve(true)
        ).catch(() => false)
        noticeWriteFailed = !recorded
      }
      if (noticeWriteFailed && !(nativePresence?.isSystemEnding?.() ?? false)) {
        const { t } = createNativeTranslator(localeSettings?.getEffectiveLocale() ?? 'en')
        await dialog
          .showMessageBox({
            type: 'warning',
            title: 'Pact',
            message: t('native.dialog.terminal_cleanup.message'),
            detail: t('native.dialog.terminal_cleanup.detail'),
            buttons: [t('native.dialog.close')],
          })
          .catch(() => undefined)
      }
    })()
    quitNoticeTask = noticeTask
    await noticeTask
    if (!utilityClient.isRunning()) await finishQuit()
    else nativePresence?.shutdownUnconfirmed()
  })().finally(() => {
    quitApproval = undefined
  })
})
