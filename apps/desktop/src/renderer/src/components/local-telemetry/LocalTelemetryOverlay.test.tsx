// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  LocalTelemetryAnalysisEvent,
  LocalTelemetryCapturePrompt,
  LocalTelemetrySaveResult,
  RpcResult,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { LocalTelemetryOverlay } from './LocalTelemetryOverlay'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('LocalTelemetryOverlay', () => {
  it('keeps dialog open without re-running showModal during note edits and preserves fast failed analysis events ahead of saveSnapshot reply', async () => {
    let captureListener: ((prompt: LocalTelemetryCapturePrompt) => void) | undefined
    let analysisListener: ((event: LocalTelemetryAnalysisEvent) => void) | undefined
    let resolveSave!: (result: RpcResult<LocalTelemetrySaveResult>) => void

    const showModalSpy = vi.fn<(this: HTMLDialogElement) => void>(
      function (this: HTMLDialogElement) {
        this.setAttribute('open', '')
      },
    )
    const closeSpy = vi.fn<(this: HTMLDialogElement) => void>(function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value: showModalSpy,
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value: closeSpy,
    })

    vi.stubGlobal('pact', {
      getLocaleSettings: () =>
        Promise.resolve({
          ok: true as const,
          value: {
            requested: { preference: 'zh-Hans', revision: 1 },
            effective: {
              locale: 'zh-Hans',
              systemLocale: 'zh-Hans',
              direction: 'ltr',
              revision: 1,
            },
          },
        }),
      updateLocaleSettings: () => Promise.resolve({ ok: true as const }),
      onLocaleChanged: () => () => undefined,
      localTelemetry: {
        getStatus: () =>
          Promise.resolve({
            ok: true as const,
            value: { enabled: true, analysisEnabled: true, analysisModel: 'gemini-4-neon-xhigh' },
          }),
        saveSnapshot: () =>
          new Promise<RpcResult<LocalTelemetrySaveResult>>((resolve) => {
            resolveSave = resolve
          }),
        cancelCapture: () => Promise.resolve({ ok: true as const, value: { cancelled: true } }),
        revealPath: () => Promise.resolve({ ok: true as const, value: { revealed: true } }),
        onCapturePrompt: (cb: (prompt: LocalTelemetryCapturePrompt) => void) => {
          captureListener = cb
          return () => undefined
        },
        onAnalysisEvent: (cb: (event: LocalTelemetryAnalysisEvent) => void) => {
          analysisListener = cb
          return () => undefined
        },
      },
    })

    const { container, getByRole } = render(
      <LocaleProvider>
        <LocalTelemetryOverlay sessionId={null} />
      </LocaleProvider>,
    )

    await vi.waitFor(() => expect(captureListener).toBeDefined())

    act(() => {
      captureListener!({
        captureId: '11111111-1111-4111-8111-111111111111',
        capturedAt: '2026-12-14T03:00:00.000Z',
        previewDataUrl: null,
        windowWidth: 1280,
        windowHeight: 800,
        analysisEnabled: true,
        analysisModel: 'gemini-4-neon-xhigh',
      })
    })

    expect(showModalSpy).toHaveBeenCalledTimes(1)
    expect(closeSpy).toHaveBeenCalledTimes(0)

    // Continuous typing & category toggling MUST NOT close/reopen the native dialog!
    const textarea = getByRole('textbox')
    fireEvent.change(textarea, { target: { value: '中文连续输入' } })
    fireEvent.change(textarea, { target: { value: '中文连续输入不丢焦点' } })
    expect(showModalSpy).toHaveBeenCalledTimes(1)
    expect(closeSpy).toHaveBeenCalledTimes(0)

    // Submit analysis -> fast failed event arrives BEFORE saveSnapshot IPC reply resolves!
    const submitBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('保存并用 Antigravity 分析'),
    )
    expect(submitBtn).toBeDefined()
    fireEvent.click(submitBtn!)

    const snapshotId = '2026-12-14_03-00-00_aabbccdd'
    const snapshotDir = `/tmp/reports/${snapshotId}`
    act(() => {
      analysisListener!({
        snapshotId,
        snapshotDir,
        status: 'started',
      })
      analysisListener!({
        snapshotId,
        snapshotDir,
        status: 'failed',
        errorCode: 'cli_disabled',
        durationMs: 12,
      })
    })

    // Now resolve saveSnapshot with analysisStarted: true -> MUST NOT regress toast back to analyzing!
    await act(async () => {
      resolveSave({
        ok: true,
        value: {
          snapshotId,
          snapshotDir,
          screenshotCount: 0,
          sessionStateIncluded: false,
          analysisStarted: true,
        },
      })
      await Promise.resolve()
    })

    const toast = container.querySelector('[data-pact-local-telemetry-toast]')
    expect(toast?.getAttribute('data-pact-local-telemetry-toast')).toBe('analysis_failed')
    expect(toast?.textContent).toContain('Antigravity CLI 当前在设置中已禁用')
  })
})
