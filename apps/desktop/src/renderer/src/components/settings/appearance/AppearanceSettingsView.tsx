import { ChevronDown } from 'lucide-react'
import { useRef } from 'react'

import type {
  AppearanceEffectiveSettings,
  AppearanceSettings,
  AppearanceTheme,
  AppInfo,
  SupportedLocalePreference,
  WindowMaterial,
} from '@pact/contracts'

import {
  MATERIAL_OPACITY_MAX,
  MATERIAL_OPACITY_MIN,
  UI_LANGUAGE_NATIVE_LABELS,
} from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'

interface AppearanceSettingsViewProps {
  settings: AppearanceSettings | undefined
  effective: AppearanceEffectiveSettings | undefined
  loading: boolean
  saving: boolean
  loadError?: string | undefined
  saveError?: string | undefined
  onThemeChange: (theme: AppearanceTheme) => void
  onMaterialChange: (material: WindowMaterial) => void
  onMaterialOpacityPreview: (opacity: number) => void
  onMaterialOpacityCommit: (opacity: number) => void
  onReset: () => void
  onRetry: () => void
  platform: AppInfo['platform'] | undefined
}

function toEffectStrength(opacity: number): number {
  return Math.round(
    ((MATERIAL_OPACITY_MAX - opacity) / (MATERIAL_OPACITY_MAX - MATERIAL_OPACITY_MIN)) * 100,
  )
}

function toMaterialOpacity(strength: number): number {
  return Math.round(
    MATERIAL_OPACITY_MAX - (strength / 100) * (MATERIAL_OPACITY_MAX - MATERIAL_OPACITY_MIN),
  )
}

function PreferenceOptions<T extends string>({
  name,
  value,
  options,
  disabled,
  onChange,
}: {
  name: string
  value: T
  options: ReadonlyArray<{ value: T; label: string; description?: string }>
  disabled: boolean
  onChange: (value: T) => void
}): React.JSX.Element {
  return (
    <div className="mt-group divide-y divide-border border-y border-border">
      {options.map((option) => (
        <label
          key={option.value}
          className="flex min-h-12 cursor-pointer items-center gap-group px-group py-2 hover:bg-surface-muted has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-[-2px] has-[:focus-visible]:outline-focus has-[:disabled]:cursor-not-allowed"
        >
          <input
            className="size-4 shrink-0 accent-focus"
            type="radio"
            name={name}
            value={option.value}
            aria-label={option.label}
            checked={value === option.value}
            disabled={disabled}
            onChange={() => onChange(option.value)}
          />
          <span className="min-w-0">
            <span className="block text-body font-medium text-primary">{option.label}</span>
            {option.description ? (
              <span className="mt-0.5 block text-caption text-secondary">{option.description}</span>
            ) : null}
          </span>
        </label>
      ))}
    </div>
  )
}

export function AppearanceSettingsView({
  settings,
  effective,
  loading,
  saving,
  loadError,
  saveError,
  onThemeChange,
  onMaterialChange,
  onMaterialOpacityPreview,
  onMaterialOpacityCommit,
  onReset,
  onRetry,
  platform,
}: AppearanceSettingsViewProps): React.JSX.Element {
  const {
    t,
    preference: localePreference,
    systemLocale,
    saving: localeSaving,
    saveError: localeSaveError,
    setPreference: setLocalePreference,
  } = useI18n()
  const lastCommittedOpacity = useRef<number | undefined>(undefined)

  const themeOptions: ReadonlyArray<{
    value: AppearanceTheme
    label: string
  }> = [
    { value: 'system', label: t('appearance.theme.system') },
    { value: 'light', label: t('appearance.theme.light') },
    { value: 'dark', label: t('appearance.theme.dark') },
  ]

  const materialOptions: ReadonlyArray<{
    value: WindowMaterial
    label: string
    description?: string
  }> = [
    {
      value: 'system',
      label: t('appearance.material.system'),
      description: t('appearance.material.system_desc'),
    },
    { value: 'solid', label: t('appearance.material.solid') },
    { value: 'translucent', label: t('appearance.material.translucent') },
  ]

  const fallbackDetail = (
    reason: AppearanceEffectiveSettings['fallbackReason'],
  ): string | undefined => {
    switch (reason) {
      case 'reduced_transparency':
        return t('appearance.fallback.reduced_transparency')
      case 'high_contrast':
        return t('appearance.fallback.high_contrast')
      case 'forced_colors':
        return t('appearance.fallback.forced_colors')
      case 'native_material_initialization_failed':
        return t('appearance.fallback.init_failed')
      case 'native_material_not_supported':
        return t('appearance.fallback.not_supported')
      default:
        return undefined
    }
  }

  const defaultValues =
    settings?.theme === 'system' &&
    settings.windowMaterial === 'system' &&
    settings.materialOpacity === 85
  const backgroundEffectActive = effective?.windowMaterial === 'translucent'
  const effectStrength = settings ? toEffectStrength(settings.materialOpacity) : 50
  const fallbackMessage =
    settings?.windowMaterial === 'translucent' || settings?.windowMaterial === 'system'
      ? fallbackDetail(effective?.fallbackReason)
      : undefined
  const commitOpacity = (opacity: number): void => {
    if (lastCommittedOpacity.current === opacity) return
    lastCommittedOpacity.current = opacity
    onMaterialOpacityCommit(opacity)
  }

  const selectedLanguageValue: SupportedLocalePreference =
    localePreference === 'en' || localePreference === 'zh-Hans' ? localePreference : 'system'

  return (
    <main className="mx-auto flex min-h-full w-full max-w-[52rem] flex-col p-section sm:p-spacious">
      <header className="border-b border-border pb-section">
        <h2 className="text-title font-medium tracking-[-0.025em] text-primary">
          {t('appearance.title')}
        </h2>
        <p className="mt-2 max-w-prose text-body text-secondary">
          {platform === 'win32' ? t('appearance.subtitle_win') : t('appearance.subtitle_mac')}
        </p>
      </header>

      <section
        className="mt-section border-b border-border pb-section"
        aria-labelledby="appearance-language-heading"
      >
        <div className="flex flex-wrap items-center justify-between gap-group">
          <div className="min-w-0">
            <label
              id="appearance-language-heading"
              htmlFor="appearance-language-select"
              className="block text-subtitle font-medium text-primary"
            >
              {t('appearance.language.label')}
            </label>
            <p className="mt-0.5 text-caption text-secondary">
              {selectedLanguageValue === 'system'
                ? t('appearance.language.follow_system_resolved', {
                    language: UI_LANGUAGE_NATIVE_LABELS[systemLocale],
                  })
                : t('appearance.language.description')}
            </p>
          </div>
          <span className="relative inline-block min-w-[10.5rem] shrink-0">
            <select
              id="appearance-language-select"
              aria-labelledby="appearance-language-heading"
              value={selectedLanguageValue}
              disabled={localeSaving}
              onChange={(event) => {
                const next = event.currentTarget.value
                if (next === 'system' || next === 'en' || next === 'zh-Hans') {
                  void setLocalePreference(next)
                }
              }}
              className="h-9 w-full cursor-pointer appearance-none rounded-control border border-border-strong bg-surface-raised py-0 pl-3 pr-8 text-body font-medium text-primary outline-none focus:border-focus focus:ring-2 focus:ring-accent-soft disabled:cursor-not-allowed disabled:bg-surface-muted disabled:opacity-60"
            >
              <option value="system">{t('appearance.language.follow_system')}</option>
              <option value="en">{UI_LANGUAGE_NATIVE_LABELS.en}</option>
              <option value="zh-Hans">{UI_LANGUAGE_NATIVE_LABELS['zh-Hans']}</option>
            </select>
            <ChevronDown
              aria-hidden="true"
              className={`pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-secondary ${localeSaving ? 'opacity-45' : ''}`}
              strokeWidth={1.75}
            />
          </span>
        </div>
        {localeSaveError ? (
          <p className="mt-2 text-caption text-danger" role="alert">
            {localeSaveError}
          </p>
        ) : null}
      </section>

      {loading ? (
        <output className="mt-section block text-body text-secondary">
          {t('appearance.loading')}
        </output>
      ) : null}

      {loadError ? (
        <div className="mt-section border-y border-border py-group" role="alert">
          <p className="text-body font-medium text-danger">{t('appearance.load_error')}</p>
          <p className="mt-1 text-caption text-secondary">{loadError}</p>
          <button
            className="mt-group h-9 rounded-control border border-border bg-surface-raised px-4 text-body font-medium text-primary hover:bg-surface-muted"
            type="button"
            onClick={onRetry}
          >
            {t('common.retry')}
          </button>
        </div>
      ) : null}

      {settings && effective ? (
        <div className="flex-1">
          <section className="mt-section" aria-labelledby="appearance-theme-heading">
            <h3 id="appearance-theme-heading" className="text-subtitle font-medium text-primary">
              {t('appearance.theme.heading')}
            </h3>
            <PreferenceOptions
              name="appearance-theme"
              value={settings.theme}
              options={themeOptions}
              disabled={saving}
              onChange={onThemeChange}
            />
          </section>

          <section className="mt-spacious" aria-labelledby="appearance-material-heading">
            <h3 id="appearance-material-heading" className="text-subtitle font-medium text-primary">
              {t('appearance.material.heading')}
            </h3>
            <PreferenceOptions
              name="appearance-material"
              value={settings.windowMaterial}
              options={materialOptions}
              disabled={saving}
              onChange={onMaterialChange}
            />
            {effective.restartRequired ? (
              <output className="mt-group block rounded-control bg-surface-muted px-group py-2 text-caption text-secondary">
                <span className="font-medium text-primary">
                  {t('appearance.material.restart_required')}
                </span>{' '}
                {t('appearance.material.restart_detail', {
                  material:
                    effective.windowMaterial === 'solid'
                      ? t('appearance.material.solid')
                      : t('appearance.material.translucent'),
                })}
              </output>
            ) : null}
            {fallbackMessage ? (
              <output className="mt-group block rounded-control bg-surface-muted px-group py-2 text-caption text-secondary">
                <span className="font-medium text-primary">
                  {t('appearance.material.using_solid')}
                </span>{' '}
                {fallbackMessage}
              </output>
            ) : null}
          </section>

          <section
            className="mt-spacious border-t border-border pt-section"
            aria-labelledby="appearance-opacity-heading"
          >
            <div className="flex items-baseline justify-between gap-group">
              <h3
                id="appearance-opacity-heading"
                className="text-subtitle font-medium text-primary"
              >
                {t('appearance.opacity.heading')}
              </h3>
              <output className="text-body font-medium text-primary" htmlFor="appearance-opacity">
                {effectStrength}
              </output>
            </div>
            <input
              id="appearance-opacity"
              className="mt-group w-full accent-focus disabled:cursor-not-allowed"
              type="range"
              min={0}
              max={100}
              value={effectStrength}
              disabled={!backgroundEffectActive}
              aria-labelledby="appearance-opacity-heading"
              aria-describedby={backgroundEffectActive ? undefined : 'appearance-opacity-help'}
              aria-valuetext={t('appearance.opacity.valuetext', { value: effectStrength })}
              onInput={(event) => {
                lastCommittedOpacity.current = undefined
                onMaterialOpacityPreview(toMaterialOpacity(Number(event.currentTarget.value)))
              }}
              onPointerUp={(event) =>
                commitOpacity(toMaterialOpacity(Number(event.currentTarget.value)))
              }
              onKeyUp={(event) => {
                if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
                  commitOpacity(toMaterialOpacity(Number(event.currentTarget.value)))
                }
              }}
              onBlur={(event) =>
                commitOpacity(toMaterialOpacity(Number(event.currentTarget.value)))
              }
            />
            <div className="flex justify-between gap-group text-caption text-secondary">
              <span>{t('appearance.opacity.subtle')}</span>
              <span>{t('appearance.opacity.strong')}</span>
            </div>
            {!backgroundEffectActive ? (
              <p id="appearance-opacity-help" className="mt-2 text-caption text-secondary">
                {effective.restartRequired
                  ? settings.windowMaterial === 'translucent' ||
                    settings.windowMaterial === 'system'
                    ? t('appearance.opacity.help_restart_translucent')
                    : t('appearance.opacity.help_restart_other')
                  : fallbackMessage
                    ? t('appearance.opacity.help_solid_fallback')
                    : t('appearance.opacity.help_choose_translucent')}
              </p>
            ) : null}
          </section>

          <footer className="mt-spacious flex flex-wrap items-center justify-between gap-group border-t border-border pt-section">
            <output className="text-caption text-secondary">
              {saving ? t('common.saving') : saveError ? t('common.not_saved') : t('common.saved')}
            </output>
            <button
              className="h-9 rounded-control border border-border bg-surface-raised px-4 text-body font-medium text-primary hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-50"
              type="button"
              disabled={saving || defaultValues}
              onClick={onReset}
            >
              {t('appearance.restore_defaults')}
            </button>
          </footer>

          {saveError ? (
            <p className="mt-group text-body text-danger" role="alert">
              {saveError}
            </p>
          ) : null}
        </div>
      ) : null}
    </main>
  )
}
