import { ipcMain } from 'electron'

import {
  IPC_CHANNELS,
  localTelemetryCancelInputSchema,
  localTelemetryPrepareCaptureInputSchema,
  localTelemetryRevealInputSchema,
  localTelemetrySaveInputSchema,
  type LocalTelemetrySaveResult,
  type LocalTelemetryStateSnapshot,
  type LocalTelemetryStatus,
  type RpcResult,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { LocalTelemetryController } from './controller'

const NOT_CONFIGURED_ERROR = {
  code: 'PERMISSION_DENIED' as const,
  message: 'Local telemetry is not configured.',
}

/**
 * Registers Local Telemetry IPC handlers.
 * Fail-closed invariant: when `controller` is undefined (no valid enabled local-telemetry.json),
 * status returns `{ enabled: false, analysisEnabled: false }` and every mutation/reveal channel
 * rejects with `PERMISSION_DENIED`.
 */
export function registerLocalTelemetryIpcHandlers(
  trust: RendererTrust,
  controller: LocalTelemetryController | undefined,
): () => void {
  ipcMain.handle(IPC_CHANNELS.localTelemetryStatus, (event): RpcResult<LocalTelemetryStatus> => {
    trust.assertTrustedMainFrame(event)
    if (!controller) {
      return { ok: true, value: { enabled: false, analysisEnabled: false } }
    }
    return { ok: true, value: controller.getStatus() }
  })

  ipcMain.handle(
    IPC_CHANNELS.localTelemetryGetState,
    async (event): Promise<RpcResult<LocalTelemetryStateSnapshot>> => {
      trust.assertTrustedMainFrame(event)
      if (!controller) {
        return {
          ok: true,
          value: {
            enabled: false,
            analysisEnabled: false,
            activeCount: 0,
            queuedCount: 0,
            entries: [],
          },
        }
      }
      return { ok: true, value: await controller.getState() }
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.localTelemetryPrepareCapture,
    (event, rawInput: unknown): RpcResult<{ prepared: boolean }> => {
      trust.assertTrustedMainFrame(event)
      if (!controller) return { ok: false, error: NOT_CONFIGURED_ERROR }
      const parsed = localTelemetryPrepareCaptureInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid capture preparation payload.' },
        }
      }
      return controller.prepareCapture(parsed.data)
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.localTelemetryTriggerCapture,
    async (event): Promise<RpcResult<{ triggered: boolean }>> => {
      trust.assertTrustedMainFrame(event)
      if (!controller) return { ok: false, error: NOT_CONFIGURED_ERROR }
      const triggered = await controller.triggerCapture()
      return { ok: true, value: { triggered } }
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.localTelemetryOpenFolder,
    async (event): Promise<RpcResult<{ opened: boolean }>> => {
      trust.assertTrustedMainFrame(event)
      if (!controller) return { ok: false, error: NOT_CONFIGURED_ERROR }
      const opened = await controller.openSnapshotsFolder()
      return { ok: true, value: { opened } }
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.localTelemetrySave,
    async (event, rawInput: unknown): Promise<RpcResult<LocalTelemetrySaveResult>> => {
      trust.assertTrustedMainFrame(event)
      if (!controller) return { ok: false, error: NOT_CONFIGURED_ERROR }
      const parsed = localTelemetrySaveInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid incident snapshot payload.' },
        }
      }
      return controller.saveSnapshot(parsed.data)
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.localTelemetryCancel,
    (event, rawInput: unknown): RpcResult<{ cancelled: true }> => {
      trust.assertTrustedMainFrame(event)
      if (!controller) return { ok: false, error: NOT_CONFIGURED_ERROR }
      const parsed = localTelemetryCancelInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid capture cancellation payload.' },
        }
      }
      return controller.cancelCapture(parsed.data.captureId)
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.localTelemetryReveal,
    async (event, rawInput: unknown): Promise<RpcResult<{ revealed: true }>> => {
      trust.assertTrustedMainFrame(event)
      if (!controller) return { ok: false, error: NOT_CONFIGURED_ERROR }
      const parsed = localTelemetryRevealInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid reveal path payload.' },
        }
      }
      return controller.revealPath(parsed.data)
    },
  )

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryStatus)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryGetState)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryPrepareCapture)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryTriggerCapture)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryOpenFolder)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetrySave)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryCancel)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryReveal)
  }
}
