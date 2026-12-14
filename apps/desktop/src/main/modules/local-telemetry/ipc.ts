import { ipcMain } from 'electron'

import {
  IPC_CHANNELS,
  localTelemetryCancelInputSchema,
  localTelemetryRevealInputSchema,
  localTelemetrySaveInputSchema,
  type LocalTelemetrySaveResult,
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
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetrySave)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryCancel)
    ipcMain.removeHandler(IPC_CHANNELS.localTelemetryReveal)
  }
}
