// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, LocaleSnapshot } from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { ComposerCleanBriefStrip } from './ComposerCleanBriefStrip'
import { useScopedCleanBriefState } from './useConversationComposerController'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stubLocale(locale: 'en' | 'zh-Hans'): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  vi.stubGlobal('pact', {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
  })
}

describe('ComposerCleanBriefStrip', () => {
  it('renders localized zh-Hans and en toggle states and calls onToggle', async () => {
    stubLocale('zh-Hans')
    const onToggle = vi.fn<() => void>()
    const { rerender } = render(
      <LocaleProvider>
        <ComposerCleanBriefStrip roleSlug="advisor" enabled={false} onToggle={onToggle} />
      </LocaleProvider>,
    )

    const toggleOff = await waitFor(() =>
      screen.getByRole('button', { name: '切换是否附带本会话前文' }),
    )
    expect(toggleOff.getAttribute('aria-pressed')).toBe('false')
    expect(toggleOff.textContent).toContain('带前文')
    expect(screen.getByText('会带上本会话前面的聊天记录与代码改动')).toBeTruthy()

    fireEvent.click(toggleOff)
    expect(onToggle).toHaveBeenCalledTimes(1)

    rerender(
      <LocaleProvider>
        <ComposerCleanBriefStrip roleSlug="advisor" enabled={true} onToggle={onToggle} />
      </LocaleProvider>,
    )
    const toggleOn = screen.getByRole('button', { name: '切换是否附带本会话前文' })
    expect(toggleOn.getAttribute('aria-pressed')).toBe('true')
    expect(toggleOn.textContent).toContain('不带前文')
    expect(screen.getByText('仅发本条消息，不把前面聊偏的记录灌给 @advisor')).toBeTruthy()

    cleanup()
    stubLocale('en')
    render(
      <LocaleProvider>
        <ComposerCleanBriefStrip roleSlug="security" enabled={true} onToggle={onToggle} />
      </LocaleProvider>,
    )
    const toggleEn = await waitFor(() =>
      screen.getByRole('button', {
        name: 'Toggle whether to include earlier chat history',
      }),
    )
    expect(toggleEn.textContent).toContain('No prior chat')
    expect(
      screen.getByText('Sends only this message so prior detours cannot bias @security'),
    ).toBeTruthy()
  })

  it('scopes cleanBriefEnabled strictly to (sessionId, roleId) so session switches and role replacements never leak', () => {
    const initialProps: { sessionId: string; roleId: string | undefined } = {
      sessionId: 'sess-a',
      roleId: 'builtin:advisor',
    }
    const { result, rerender } = renderHook(
      ({ sessionId, roleId }: { sessionId: string; roleId: string | undefined }) =>
        useScopedCleanBriefState(sessionId, roleId),
      { initialProps },
    )

    expect(result.current.enabled).toBe(false)
    act(() => {
      result.current.toggle()
    })
    expect(result.current.enabled).toBe(true)

    // Switching to Session B with an identical @advisor draft MUST NOT inherit Session A's toggle.
    rerender({ sessionId: 'sess-b', roleId: 'builtin:advisor' })
    expect(result.current.enabled).toBe(false)

    // Re-enable on Session B, then replace @advisor directly with @reviewer -> immediately resets.
    act(() => {
      result.current.toggle()
    })
    expect(result.current.enabled).toBe(true)
    rerender({ sessionId: 'sess-b', roleId: 'role-reviewer' })
    expect(result.current.enabled).toBe(false)

    // Clearing targetRoleId disables cleanly.
    rerender({ sessionId: 'sess-b', roleId: undefined })
    expect(result.current.enabled).toBe(false)
  })
})
