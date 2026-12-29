// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, LocaleSnapshot } from '@pact/contracts'

import { LocaleProvider, resolveDisplayTitle, useI18n } from './LocaleProvider'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  document.documentElement.lang = ''
  document.documentElement.dir = ''
})

function Probe(): React.JSX.Element {
  const { locale, preference, systemLocale, saving, saveError, t, setPreference } = useI18n()
  return (
    <div>
      <output data-testid="locale">{locale}</output>
      <output data-testid="preference">{preference}</output>
      <output data-testid="system-locale">{systemLocale}</output>
      <output data-testid="saving">{String(saving)}</output>
      <output data-testid="placeholder">{resolveDisplayTitle('New session', 'session', t)}</output>
      <output data-testid="side-chat-placeholder">
        {resolveDisplayTitle('New side chat', 'side_chat', t)}
      </output>
      <output data-testid="custom-title">{resolveDisplayTitle('New session', undefined, t)}</output>
      {saveError ? <p role="alert">{saveError}</p> : null}
      <button type="button" onClick={() => void setPreference('zh-Hans')}>
        Switch zh-Hans
      </button>
    </div>
  )
}

describe('LocaleProvider and resolveDisplayTitle', () => {
  it('subscribes before initial read, syncs html lang/dir, ignores stale revisions, and preserves user custom titles', async () => {
    const callOrder: string[] = []
    let listener: ((snapshot: LocaleSnapshot) => void) | undefined

    const initialSnapshot: LocaleSnapshot = {
      requested: { preference: 'system', revision: 2 },
      effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 2 },
    }
    const updatedSnapshot: LocaleSnapshot = {
      requested: { preference: 'zh-Hans', revision: 3 },
      effective: { locale: 'zh-Hans', systemLocale: 'en', direction: 'ltr', revision: 3 },
    }

    const onLocaleChanged = vi.fn<DesktopBridge['onLocaleChanged']>((cb) => {
      callOrder.push('subscribe')
      listener = cb
      return () => {
        callOrder.push('unsubscribe')
        listener = undefined
      }
    })
    const getLocaleSettings = vi.fn<DesktopBridge['getLocaleSettings']>(async () => {
      callOrder.push('get')
      return { ok: true, value: initialSnapshot }
    })
    const updateLocaleSettings = vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: updatedSnapshot,
    }))

    vi.stubGlobal('pact', {
      onLocaleChanged,
      getLocaleSettings,
      updateLocaleSettings,
    })

    const view = render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )

    await waitFor(() => expect(getLocaleSettings).toHaveBeenCalledOnce())
    expect(callOrder.slice(0, 2)).toEqual(['subscribe', 'get'])
    expect(document.documentElement.lang).toBe('en')
    expect(document.documentElement.dir).toBe('ltr')
    expect(screen.getByTestId('placeholder').textContent).toBe('New session')
    expect(screen.getByTestId('side-chat-placeholder').textContent).toBe('New side chat')

    // Switch to zh-Hans via bridge.
    fireEvent.click(screen.getByRole('button', { name: 'Switch zh-Hans' }))
    await waitFor(() => expect(screen.getByTestId('locale').textContent).toBe('zh-Hans'))
    expect(updateLocaleSettings).toHaveBeenCalledExactlyOnceWith({ preference: 'zh-Hans' })
    expect(document.documentElement.lang).toBe('zh-Hans')
    expect(screen.getByTestId('placeholder').textContent).toBe('新会话')
    expect(screen.getByTestId('side-chat-placeholder').textContent).toBe('新侧边对话')
    // User-authored title literally named "New session" (no placeholderKind) stays untouched.
    expect(screen.getByTestId('custom-title').textContent).toBe('New session')

    // Stale lower-revision push event is ignored.
    act(() => {
      listener?.(initialSnapshot)
    })
    expect(screen.getByTestId('locale').textContent).toBe('zh-Hans')

    view.unmount()
    expect(callOrder.at(-1)).toBe('unsubscribe')
  })

  it('surfaces save errors cleanly when updateLocaleSettings fails', async () => {
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: {
          requested: { preference: 'system', revision: 0 },
          effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 0 },
        },
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Database is busy.' },
      })),
    })

    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Switch zh-Hans' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Database is busy.')
    expect(screen.getByTestId('locale').textContent).toBe('en')
  })

  it('W6: adopts window.pact.initialLocale on frame 0 without English flash (zero FOEL)', () => {
    vi.stubGlobal('pact', {
      initialLocale: 'zh-Hans',
    })
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )
    expect(screen.getByTestId('locale').textContent).toBe('zh-Hans')
    expect(document.documentElement.lang).toBe('zh-Hans')
    expect(screen.getByTestId('placeholder').textContent).toBe('新会话')
  })

  it('W6 R1: ignores out-of-order lower-revision updateLocaleSettings responses on rapid switching', async () => {
    let resolveRev1!: (value: Awaited<ReturnType<DesktopBridge['updateLocaleSettings']>>) => void
    let callNum = 0
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: {
          requested: { preference: 'system', revision: 0 },
          effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 0 },
        },
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => {
        callNum += 1
        if (callNum === 1) {
          return new Promise((resolve) => {
            resolveRev1 = resolve
          })
        }
        return {
          ok: true,
          value: {
            requested: { preference: 'en', revision: 2 },
            effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 2 },
          },
        }
      }),
    })

    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Switch zh-Hans' }))
    fireEvent.click(screen.getByRole('button', { name: 'Switch zh-Hans' }))
    await waitFor(() => expect(callNum).toBe(2))

    // Late rev 1 ('zh-Hans') arrives AFTER rev 2 ('en') already settled -> must NOT revert to zh-Hans!
    await act(async () => {
      resolveRev1({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: { locale: 'zh-Hans', systemLocale: 'en', direction: 'ltr', revision: 1 },
        },
      })
    })
    expect(screen.getByTestId('locale').textContent).toBe('en')
  })
})
