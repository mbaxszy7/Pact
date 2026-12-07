// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AppearanceEffectiveSettings,
  AppearanceSettings,
  DesktopBridge,
} from '@pact/contracts'

import { LocaleProvider } from '../../../i18n/LocaleProvider'
import { AppearanceSettingsView } from './AppearanceSettingsView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  document.documentElement.lang = ''
  document.documentElement.dir = ''
})

const settings: AppearanceSettings = {
  theme: 'dark',
  windowMaterial: 'translucent',
  materialOpacity: 85,
  revision: 1,
}

const effective: AppearanceEffectiveSettings = {
  theme: 'dark',
  windowMaterial: 'translucent',
  revision: 1,
}

function renderSettings(
  options: {
    settings?: AppearanceSettings
    effective?: AppearanceEffectiveSettings
    onPreview?: (opacity: number) => void
    onCommit?: (opacity: number) => void
    platform?: 'win32' | 'darwin'
  } = {},
): void {
  render(
    <AppearanceSettingsView
      settings={options.settings ?? settings}
      effective={options.effective ?? effective}
      loading={false}
      saving={false}
      onThemeChange={() => undefined}
      onMaterialChange={() => undefined}
      onMaterialOpacityPreview={options.onPreview ?? (() => undefined)}
      onMaterialOpacityCommit={options.onCommit ?? (() => undefined)}
      onReset={() => undefined}
      onRetry={() => undefined}
      platform={options.platform ?? 'darwin'}
    />,
  )
}

describe('Appearance transparency control', () => {
  it('explains a pending Windows restart and disables strength until transparency is active', () => {
    renderSettings({
      platform: 'win32',
      effective: { ...effective, windowMaterial: 'solid', restartRequired: true },
    })
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Translucent' }).checked).toBe(true)
    expect(screen.getByText(/Currently using Solid/)).toBeTruthy()
    expect(screen.getByText(/Closing the window keeps Pact running/)).toBeTruthy()
    expect(
      screen.getByRole<HTMLInputElement>('slider', { name: 'Transparency strength' }).disabled,
    ).toBe(true)
  })

  it('does not show a pending-restart notice after saved Translucent is loaded on startup', () => {
    renderSettings({ platform: 'win32' })
    expect(screen.queryByText(/Currently using Solid/)).toBeNull()
    expect(
      screen.getByRole<HTMLInputElement>('slider', { name: 'Transparency strength' }).disabled,
    ).toBe(false)
  })

  it('shows a 0–100 strength scale while preserving the stored 70–100 range', () => {
    const onPreview = vi.fn<(opacity: number) => void>()
    const onCommit = vi.fn<(opacity: number) => void>()
    renderSettings({ onPreview, onCommit })
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Transparency strength' })
    expect(slider.min).toBe('0')
    expect(slider.max).toBe('100')
    expect(slider.value).toBe('50')

    fireEvent.input(slider, { target: { value: '100' } })
    fireEvent.pointerUp(slider, { target: { value: '100' } })
    expect(onPreview).toHaveBeenLastCalledWith(70)
    expect(onCommit).toHaveBeenLastCalledWith(70)
  })

  it('maps both endpoints and shows only the useful fallback message', () => {
    const onPreview = vi.fn<(opacity: number) => void>()
    renderSettings({ settings: { ...settings, materialOpacity: 70 }, onPreview })
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Transparency strength' })
    expect(slider.value).toBe('100')
    fireEvent.input(slider, { target: { value: '0' } })
    expect(onPreview).toHaveBeenLastCalledWith(100)
  })

  it('keeps the slider disabled and explains an explicit Translucent fallback', () => {
    renderSettings({
      effective: {
        ...effective,
        windowMaterial: 'solid',
        fallbackReason: 'reduced_transparency',
      },
    })
    expect(
      screen.getByRole<HTMLInputElement>('slider', { name: 'Transparency strength' }).disabled,
    ).toBe(true)
    expect(screen.getByText(/Using Solid/)).toBeTruthy()
    expect(screen.getByText(/Your system is reducing transparency/)).toBeTruthy()
    expect(screen.queryByText(/native material API/i)).toBeNull()
  })

  it('switches interface language live from the single-row dropdown and keeps Restore defaults independent', async () => {
    const updateLocaleSettings = vi.fn<DesktopBridge['updateLocaleSettings']>(
      async ({ preference }) => ({
        ok: true,
        value: {
          requested: { preference, revision: 1 },
          effective: {
            locale: preference === 'system' ? 'en' : preference,
            systemLocale: 'en',
            direction: 'ltr',
            revision: 1,
          },
        },
      }),
    )
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: {
          requested: { preference: 'system', revision: 0 },
          effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 0 },
        },
      })),
      updateLocaleSettings,
    })

    const onReset = vi.fn<() => void>()
    render(
      <LocaleProvider>
        <AppearanceSettingsView
          settings={settings}
          effective={effective}
          loading={false}
          saving={false}
          onThemeChange={() => undefined}
          onMaterialChange={() => undefined}
          onMaterialOpacityPreview={() => undefined}
          onMaterialOpacityCommit={() => undefined}
          onReset={onReset}
          onRetry={() => undefined}
          platform="darwin"
        />
      </LocaleProvider>,
    )

    expect(screen.getByText('Following system: English')).toBeTruthy()
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Language' })
    expect(select.value).toBe('system')

    fireEvent.change(select, { target: { value: 'zh-Hans' } })

    await waitFor(() => expect(screen.getByRole('heading', { name: '外观' })).toBeTruthy())
    expect(document.documentElement.lang).toBe('zh-Hans')
    expect(updateLocaleSettings).toHaveBeenCalledExactlyOnceWith({ preference: 'zh-Hans' })

    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    expect(onReset).toHaveBeenCalledOnce()
    expect(updateLocaleSettings).toHaveBeenCalledOnce()
  })
})
