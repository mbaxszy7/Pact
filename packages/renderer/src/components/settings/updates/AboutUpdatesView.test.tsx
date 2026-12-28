// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AppInfo, DesktopBridge, SupportedUiLocale, UpdateState } from '@pact/contracts'

import { LocaleProvider } from '../../../i18n/LocaleProvider'
import { AboutUpdatesView } from './AboutUpdatesView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  document.documentElement.lang = ''
  document.documentElement.dir = ''
})

const appInfo: AppInfo = {
  name: 'Pact',
  version: '0.4.0',
  platform: 'darwin',
  arch: 'arm64',
  packaged: true,
}

const updateState: UpdateState = {
  enabled: true,
  preferencesReady: true,
  currentVersion: '0.4.0',
  autoCheck: true,
  revision: 1,
  latest: {
    version: '0.5.0',
    publishedAt: '2026-11-16T12:00:00.000Z',
    url: 'https://github.com/mbaxszy7/Pact/releases/tag/v0.5.0',
  },
  checkedAt: '2026-11-16T12:00:00.000Z',
  retryAt: null,
  noticePending: true,
  checking: false,
  error: null,
  updateAvailable: true,
  stateVersion: 1,
  settingsRequest: 0,
}

function renderWithLocale(locale: SupportedUiLocale): void {
  vi.stubGlobal('pact', {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: {
        requested: { preference: locale, revision: 1 },
        effective: { locale, systemLocale: 'en', direction: 'ltr', revision: 1 },
      },
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(),
  })

  render(
    <LocaleProvider>
      <AboutUpdatesView
        appInfo={appInfo}
        state={updateState}
        busy={false}
        error={undefined}
        onCheck={() => undefined}
        onRetry={() => undefined}
        onAutoCheckChange={() => undefined}
      />
    </LocaleProvider>,
  )
}

describe('AboutUpdatesView localization', () => {
  it('renders localized labels and formats release dates with the active locale', async () => {
    renderWithLocale('zh-Hans')

    await waitFor(() => expect(screen.getByRole('heading', { name: '关于与更新' })).not.toBeNull())
    expect(screen.getByText('发现新版本')).not.toBeNull()
    const timeEls = screen.getAllByText(
      (content, element) => element?.tagName === 'TIME' && content.includes('2026'),
    )
    expect(timeEls).toHaveLength(2)
    for (const timeEl of timeEls) {
      expect(timeEl.textContent).toContain('2026年11月16日')
      expect(timeEl.textContent).not.toContain('Nov')
    }
  })
})
