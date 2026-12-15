// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  LocalTelemetryAnalysisEvent,
  LocalTelemetryCapturePrompt,
  LocalTelemetrySaveResult,
  LocalTelemetryStateSnapshot,
  RpcResult,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { LocalTelemetrySettingsView } from '../settings/local-telemetry/LocalTelemetrySettingsView'
import { LocalTelemetryOverlay } from './LocalTelemetryOverlay'
import { useLocalTelemetry } from './useLocalTelemetry'

function SettingsAndOverlayHarness(): React.JSX.Element {
  const flow = useLocalTelemetry(null)
  return (
    <>
      <LocalTelemetryOverlay sessionId={null} telemetry={flow} />
      <LocalTelemetrySettingsView telemetry={flow} />
    </>
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('LocalTelemetryOverlay', () => {
  it.each([
    ['agy', 'Antigravity'],
    ['codex', 'Codex'],
  ] as const)(
    '%s keeps dialog open without re-running showModal during note edits and preserves fast failed analysis events ahead of saveSnapshot reply',
    async (analysisAgent, displayName) => {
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
              value: {
                enabled: true,
                analysisEnabled: true,
                analysisAgent,
                analysisModel: analysisAgent === 'codex' ? 'gpt-test' : 'gemini-4-neon-high',
              },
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
          analysisAgent,
          analysisModel: analysisAgent === 'codex' ? 'gpt-test' : 'gemini-4-neon-high',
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
        btn.textContent?.includes(`保存并用 ${displayName} 分析`),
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
      expect(toast?.textContent).toContain(`${displayName} CLI 当前在设置中已禁用`)
    },
  )

  it('dismisses analyzing toast cleanly, localizes errorCode in zh-Hans, and guards out-of-order getState responses', async () => {
    let analysisListener: ((event: LocalTelemetryAnalysisEvent) => void) | undefined
    const pendingStateResolvers: ((res: RpcResult<LocalTelemetryStateSnapshot>) => void)[] = []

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
            value: { enabled: true, analysisEnabled: true, analysisModel: 'gemini-4-neon-high' },
          }),
        getState: () =>
          new Promise<RpcResult<LocalTelemetryStateSnapshot>>((resolve) => {
            pendingStateResolvers.push(resolve)
          }),
        saveSnapshot: () =>
          Promise.resolve({
            ok: false as const,
            error: { code: 'CONFLICT' as const, message: 'unused' },
          }),
        cancelCapture: () => Promise.resolve({ ok: true as const, value: { cancelled: true } }),
        revealPath: () => Promise.resolve({ ok: true as const, value: { revealed: true } }),
        triggerCapture: () => Promise.resolve({ ok: true as const, value: { triggered: true } }),
        openSnapshotsFolder: () => Promise.resolve({ ok: true as const, value: { opened: true } }),
        prepareCapture: () => Promise.resolve({ ok: true as const, value: { prepared: true } }),
        onCapturePrompt: () => () => undefined,
        onAnalysisEvent: (cb: (event: LocalTelemetryAnalysisEvent) => void) => {
          analysisListener = cb
          return () => undefined
        },
      },
    })

    const { container } = render(
      <LocaleProvider>
        <SettingsAndOverlayHarness />
      </LocaleProvider>,
    )

    await vi.waitFor(() => expect(analysisListener).toBeDefined())
    await vi.waitFor(() => expect(pendingStateResolvers.length).toBeGreaterThanOrEqual(1))

    // Stale getState #1 returns 'running', then live event transitions to 'completed', then stale #1 finally resolves AFTER live event?
    // Test reverse ordering: start #1 while running, emit 'completed', then resolve #1 with 'running' -> MUST stay 'completed'!
    const snapshotId = '2026-12-14_04-00-00_11223344'
    const snapshotDir = `/tmp/reports/${snapshotId}`
    const staleResolver = pendingStateResolvers[0]!

    act(() => {
      analysisListener!({
        snapshotId,
        snapshotDir,
        status: 'started',
        model: 'gemini-4-neon-high',
      })
    })
    const settingsView = container.querySelector('[data-pact-local-telemetry-settings]')!
    expect(
      settingsView
        .querySelector('[data-pact-local-telemetry-entry]')
        ?.getAttribute('data-pact-local-telemetry-entry'),
    ).toBe('running')
    const closeBgBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('关闭，保持后台分析'),
    )
    expect(closeBgBtn).toBeDefined()
    fireEvent.click(closeBgBtn!)
    expect(container.querySelector('[data-pact-local-telemetry-toast]')).toBeNull()

    // Live completion arrives and notifies user again!
    act(() => {
      analysisListener!({
        snapshotId,
        snapshotDir,
        status: 'completed',
        analysisFile: `${snapshotDir}/analysis.md`,
        durationMs: 5000,
      })
    })
    expect(
      container
        .querySelector('[data-pact-local-telemetry-toast]')
        ?.getAttribute('data-pact-local-telemetry-toast'),
    ).toBe('analysis_done')

    const entryNode = settingsView.querySelector('[data-pact-local-telemetry-entry]')
    expect(entryNode?.getAttribute('data-pact-local-telemetry-entry')).toBe('completed')
    expect(settingsView.textContent).toContain('报告已生成')
    expect(settingsView.textContent).not.toContain('正在分析…')

    // Now resolve the older pre-completion getState request with stale 'running' status -> MUST NOT regress Settings view!
    await act(async () => {
      staleResolver({
        ok: true,
        value: {
          enabled: true,
          analysisEnabled: true,
          activeCount: 1,
          queuedCount: 0,
          entries: [
            {
              snapshotId,
              snapshotDir,
              capturedAt: '2026-12-14T04:00:00.000Z',
              status: 'running',
            },
          ],
        },
      })
      await Promise.resolve()
    })
    expect(
      settingsView
        .querySelector('[data-pact-local-telemetry-entry]')
        ?.getAttribute('data-pact-local-telemetry-entry'),
    ).toBe('completed')
    expect(settingsView.textContent).not.toContain('正在分析…')

    // Resolve newest getState with a local timeout entry (no English errorMessage) -> renders localized Chinese error!
    const latestResolver = pendingStateResolvers[pendingStateResolvers.length - 1]!
    await act(async () => {
      latestResolver({
        ok: true,
        value: {
          enabled: true,
          analysisEnabled: true,
          activeCount: 0,
          queuedCount: 0,
          entries: [
            {
              snapshotId: '2026-12-14_04-01-00_55667788',
              snapshotDir: '/tmp/reports/2026-12-14_04-01-00_55667788',
              capturedAt: '2026-12-14T04:01:00.000Z',
              status: 'timeout',
              errorCode: 'timeout',
            },
          ],
        },
      })
      await Promise.resolve()
    })
    expect(settingsView.textContent).toContain('后台分析长时间无新输出')
  })
})
