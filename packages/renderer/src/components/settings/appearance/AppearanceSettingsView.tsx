import { Check, Info, TriangleAlert } from 'lucide-react'
import { useRef } from 'react'

import type {
  AppearanceConversationWidth,
  AppearanceEffectiveSettings,
  AppearanceSettings,
  AppearanceTextSize,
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

import { isWebClientEnvironment } from '../../../app/client-environment'
import { APPEARANCE_TEXT_SIZE_METRICS } from '../../../app/useAppearanceSettings'
import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import { SettingsSelect } from '../session/SettingsSelect'

interface AppearanceSettingsViewProps {
  settings: AppearanceSettings | undefined
  effective: AppearanceEffectiveSettings | undefined
  loading: boolean
  saving: boolean
  loadError?: string | undefined
  saveError?: string | undefined
  onThemeChange: (theme: AppearanceTheme) => void
  onTextSizeChange: (textSize: AppearanceTextSize) => void
  onConversationWidthChange: (conversationWidth: AppearanceConversationWidth) => void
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

function ThemePreviewThumb({ theme }: { theme: AppearanceTheme }): React.JSX.Element {
  if (theme === 'system') {
    return (
      <div
        aria-hidden="true"
        className="grid h-[58px] grid-cols-2 overflow-hidden rounded-[7px] border border-border-strong"
      >
        <div className="flex flex-col gap-1 bg-[#ebf5ff] p-1.5">
          <div className="flex flex-1 flex-col gap-1 rounded-[5px] border border-[#0a0d12]/10 bg-[#fafdff] p-1.5">
            <span className="ml-auto h-2 w-3/4 rounded-sm bg-[#f1e6ff]" />
            <span className="h-1 w-5 rounded-full bg-[#d96636]/85" />
            <span className="h-1 w-4/5 rounded-full bg-[#0a0d12]/15" />
          </div>
        </div>
        <div className="flex flex-col gap-1 bg-[#0f1720] p-1.5">
          <div className="flex flex-1 flex-col gap-1 rounded-[5px] border border-[#f2f7fb]/10 bg-[#141e28] p-1.5">
            <span className="ml-auto h-2 w-3/4 rounded-sm bg-[#2b2941]" />
            <span className="h-1 w-5 rounded-full bg-[#6ee7a8]/85" />
            <span className="h-1 w-4/5 rounded-full bg-[#f2f7fb]/20" />
          </div>
        </div>
      </div>
    )
  }

  const isLight = theme === 'light'
  return (
    <div
      aria-hidden="true"
      className={`grid h-[58px] grid-cols-[28%_72%] overflow-hidden rounded-[7px] border border-border-strong ${
        isLight ? 'bg-[#ebf5ff]' : 'bg-[#0f1720]'
      }`}
    >
      <div className="flex flex-col gap-1 p-1.5">
        <div className="mb-0.5 flex gap-[3px]">
          <span className="size-1 rounded-full bg-[#ff5f57]/75" />
          <span className="size-1 rounded-full bg-[#febc2e]/75" />
          <span className="size-1 rounded-full bg-[#28c840]/75" />
        </div>
        <span
          className={`h-1 w-5/6 rounded-full ${isLight ? 'bg-[#0069e0]/25' : 'bg-[#67b1ff]/30'}`}
        />
        <span
          className={`h-1 w-2/3 rounded-full ${isLight ? 'bg-[#0a0d12]/12' : 'bg-[#f2f7fb]/15'}`}
        />
        <span
          className={`h-1 w-3/4 rounded-full ${isLight ? 'bg-[#0a0d12]/10' : 'bg-[#f2f7fb]/12'}`}
        />
      </div>
      <div
        className={`my-1 mr-1 flex flex-col gap-1 rounded-[5px] border p-1.5 ${
          isLight ? 'border-[#0a0d12]/10 bg-[#fafdff]' : 'border-[#f2f7fb]/10 bg-[#141e28]'
        }`}
      >
        <span
          className={`ml-auto h-2 w-1/2 rounded-sm ${isLight ? 'bg-[#f1e6ff]' : 'bg-[#2b2941]'}`}
        />
        <span
          className={`h-1 w-5 rounded-full ${isLight ? 'bg-[#d96636]/85' : 'bg-[#f79a72]/90'}`}
        />
        <span
          className={`h-1 w-5/6 rounded-full ${isLight ? 'bg-[#0a0d12]/15' : 'bg-[#f2f7fb]/20'}`}
        />
        <span
          className={`h-1 w-3/5 rounded-full ${isLight ? 'bg-[#0a0d12]/12' : 'bg-[#f2f7fb]/14'}`}
        />
      </div>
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
  onTextSizeChange,
  onConversationWidthChange,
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

  const themeOptions: ReadonlyArray<{ value: AppearanceTheme; label: string }> = [
    { value: 'system', label: t('appearance.theme.system') },
    { value: 'light', label: t('appearance.theme.light') },
    { value: 'dark', label: t('appearance.theme.dark') },
  ]

  const textSizeOptions: ReadonlyArray<{ value: AppearanceTextSize; label: string }> = [
    { value: 'small', label: t('appearance.text_size.small') },
    { value: 'default', label: t('appearance.text_size.default') },
    { value: 'large', label: t('appearance.text_size.large') },
    { value: 'xl', label: t('appearance.text_size.xl') },
  ]

  const conversationWidthOptions: ReadonlyArray<{
    value: AppearanceConversationWidth
    label: string
    description: string
  }> = [
    {
      value: 'standard',
      label: t('appearance.width.standard'),
      description: t('appearance.width.standard_desc'),
    },
    {
      value: 'wide',
      label: t('appearance.width.wide'),
      description: t('appearance.width.wide_desc'),
    },
  ]

  const materialOptions: ReadonlyArray<{
    value: WindowMaterial
    label: string
    description: string
  }> = [
    {
      value: 'system',
      label: t('appearance.material.system'),
      description: t('appearance.material.system_desc'),
    },
    {
      value: 'solid',
      label: t('appearance.material.solid'),
      description: t('appearance.material.solid_desc'),
    },
    {
      value: 'translucent',
      label: t('appearance.material.translucent'),
      description: t('appearance.material.translucent_desc'),
    },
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

  const isWeb = isWebClientEnvironment()
  const defaultValues =
    settings?.theme === 'system' &&
    (isWeb || (settings.windowMaterial === 'system' && settings.materialOpacity === 85)) &&
    settings.textSize === 'default' &&
    settings.conversationWidth === 'standard'
  const activeTextSizeMetrics = APPEARANCE_TEXT_SIZE_METRICS[settings?.textSize ?? 'default']
  const activeWidthDesc =
    conversationWidthOptions.find((option) => option.value === settings?.conversationWidth)
      ?.description ?? t('appearance.width.standard_desc')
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

  const activeMaterialDesc =
    materialOptions.find((option) => option.value === settings?.windowMaterial)?.description ??
    t('appearance.material.system_desc')

  return (
    <main className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section py-spacious sm:px-spacious max-[699px]:px-4 max-[699px]:py-5">
      <header className="border-b border-border pb-section">
        <h1 className="text-title font-medium tracking-[-0.025em] text-primary">
          {t('appearance.title')}
        </h1>
        <p className="mt-group max-w-[68ch] text-body leading-relaxed text-secondary">
          {isWeb
            ? t('web.appearance.subtitle')
            : platform === 'win32'
              ? t('appearance.subtitle_win')
              : t('appearance.subtitle_mac')}
        </p>
      </header>

      <div className="flex flex-1 flex-col gap-5 py-section">
        {/* Card 1: Interface Language */}
        <section
          className="rounded-card border border-border bg-surface-raised p-5"
          aria-labelledby="appearance-language-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-group">
            <div className="min-w-0 flex-1">
              <label
                id="appearance-language-heading"
                htmlFor="appearance-language-select"
                className="block text-body font-medium tracking-[-0.01em] text-primary"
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
            <div className="flex shrink-0">
              <SettingsSelect
                inline
                contentWidth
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
              >
                <option value="system">{t('appearance.language.follow_system')}</option>
                <option value="en">{UI_LANGUAGE_NATIVE_LABELS.en}</option>
                <option value="zh-Hans">{UI_LANGUAGE_NATIVE_LABELS['zh-Hans']}</option>
              </SettingsSelect>
            </div>
          </div>
          {localeSaveError ? (
            <p className="mt-2.5 text-caption text-danger" role="alert">
              {localeSaveError}
            </p>
          ) : null}
        </section>

        {loading ? (
          <output className="block rounded-card border border-border bg-surface-raised p-5 text-body text-secondary">
            {t('appearance.loading')}
          </output>
        ) : null}

        {loadError ? (
          <div className="rounded-card bg-danger-muted p-5 text-body text-danger" role="alert">
            <p className="font-medium">{t('appearance.load_error')}</p>
            <p className="mt-1 text-caption opacity-90">{loadError}</p>
            <button
              className="mt-group h-9 rounded-control border border-current px-4 text-body font-medium hover:bg-surface-raised/20"
              type="button"
              onClick={onRetry}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : null}

        {settings && effective ? (
          <>
            {/* Card 2: Theme (3-column visual preview cards with native radio inputs) */}
            <section
              className="flex flex-col gap-3.5 rounded-card border border-border bg-surface-raised p-5"
              aria-labelledby="appearance-theme-heading"
            >
              <div className="min-w-0">
                <h2
                  id="appearance-theme-heading"
                  className="text-body font-medium tracking-[-0.01em] text-primary"
                >
                  {t('appearance.theme.heading')}
                </h2>
                <p className="mt-0.5 text-caption text-secondary">
                  {t('appearance.theme.description')}
                </p>
              </div>
              <div
                className="grid grid-cols-1 gap-3 sm:grid-cols-3"
                role="radiogroup"
                aria-labelledby="appearance-theme-heading"
              >
                {themeOptions.map((option) => {
                  const selected = settings.theme === option.value
                  return (
                    <label
                      key={option.value}
                      className={`group flex cursor-pointer flex-col gap-2 rounded-[10px] border p-2 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 ${
                        selected
                          ? 'border-focus bg-surface ring-2 ring-accent-soft'
                          : 'border-border-strong bg-surface hover:border-tertiary'
                      }`}
                    >
                      <input
                        className="sr-only"
                        type="radio"
                        name="appearance-theme"
                        value={option.value}
                        aria-label={option.label}
                        checked={selected}
                        disabled={saving}
                        onChange={() => onThemeChange(option.value)}
                      />
                      <ThemePreviewThumb theme={option.value} />
                      <span className="flex items-center justify-between px-0.5">
                        <span className="text-caption font-medium text-primary">
                          {option.label}
                        </span>
                        {selected ? (
                          <span
                            aria-hidden="true"
                            className="grid size-4 place-items-center rounded-pill bg-focus text-white"
                          >
                            <Check className="size-2.5" strokeWidth={2.6} />
                          </span>
                        ) : (
                          <span
                            aria-hidden="true"
                            className="size-4 rounded-pill border border-border-strong"
                          />
                        )}
                      </span>
                    </label>
                  )
                })}
              </div>
            </section>

            {/* Card 3: Text & Reading (Text size + Live preview + Conversation width) */}
            <section
              className="flex flex-col gap-4 rounded-card border border-border bg-surface-raised p-5"
              aria-labelledby="appearance-text-size-heading"
            >
              <div className="flex flex-wrap items-center justify-between gap-group">
                <div className="min-w-0 flex-1">
                  <h2
                    id="appearance-text-size-heading"
                    className="text-body font-medium tracking-[-0.01em] text-primary"
                  >
                    {t('appearance.text_size.heading')}
                  </h2>
                  <p className="mt-0.5 text-caption text-secondary tabular-nums">
                    {t('appearance.text_size.summary', {
                      prose: activeTextSizeMetrics.prose,
                      code: activeTextSizeMetrics.code,
                      ui: activeTextSizeMetrics.ui,
                    })}
                  </p>
                </div>
                <div
                  className="inline-flex shrink-0 rounded-control border border-border-strong bg-surface-muted p-0.5"
                  role="radiogroup"
                  aria-labelledby="appearance-text-size-heading"
                >
                  {textSizeOptions.map((option) => {
                    const selected = settings.textSize === option.value
                    return (
                      <label
                        key={option.value}
                        className={`cursor-pointer rounded-md px-3 py-1 text-caption font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-focus has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 ${
                          selected
                            ? 'bg-surface-raised text-primary shadow-xs'
                            : 'text-secondary hover:text-primary'
                        }`}
                      >
                        <input
                          className="sr-only"
                          type="radio"
                          name="appearance-text-size"
                          value={option.value}
                          aria-label={option.label}
                          checked={selected}
                          disabled={saving}
                          onChange={() => onTextSizeChange(option.value)}
                        />
                        <span>{option.label}</span>
                      </label>
                    )
                  })}
                </div>
              </div>

              <div
                aria-hidden="true"
                className="flex flex-col gap-2 rounded-[10px] border border-border bg-surface px-4 py-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-caption font-medium text-secondary">
                    <span className="size-1.5 rounded-pill bg-speaker-claude-foreground" />
                    {t('appearance.text_size.preview_label')}
                  </span>
                  <span className="font-mono text-caption tabular-nums text-tertiary">
                    {activeTextSizeMetrics.prose}px / {activeTextSizeMetrics.code}px
                  </span>
                </div>
                <p className="text-body leading-[1.64] text-pretty text-primary dark:leading-[1.68]">
                  {t('appearance.text_size.preview_prose_prefix')}
                  <code className="rounded-[5px] border border-code-border bg-code-surface px-1.5 py-[0.1em] font-mono text-[0.88em] text-code-foreground">
                    src/theme.ts
                  </code>
                  {t('appearance.text_size.preview_prose_middle')}
                  <code className="rounded-[5px] border border-code-border bg-code-surface px-1.5 py-[0.1em] font-mono text-[0.88em] text-code-foreground">
                    src/layout.css
                  </code>
                  {t('appearance.text_size.preview_prose_suffix')}
                </p>
                <ScrollArea
                  as="pre"
                  axis="x"
                  inset="compact"
                  className="rounded-control border border-code-border bg-code-block-surface px-3 py-2"
                  viewportClassName="m-0 font-mono text-code text-code-foreground"
                >
                  <code>git diff --stat &amp;&amp; pnpm test --run</code>
                </ScrollArea>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-group border-t border-border pt-4">
                <div className="min-w-0 flex-1">
                  <h2
                    id="appearance-width-heading"
                    className="text-body font-medium tracking-[-0.01em] text-primary"
                  >
                    {t('appearance.width.heading')}
                  </h2>
                  <p className="mt-0.5 text-caption text-secondary">{activeWidthDesc}</p>
                </div>
                <div
                  className="inline-flex shrink-0 rounded-control border border-border-strong bg-surface-muted p-0.5"
                  role="radiogroup"
                  aria-labelledby="appearance-width-heading"
                >
                  {conversationWidthOptions.map((option) => {
                    const selected = settings.conversationWidth === option.value
                    return (
                      <label
                        key={option.value}
                        className={`cursor-pointer rounded-md px-3 py-1 text-caption font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-focus has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 ${
                          selected
                            ? 'bg-surface-raised text-primary shadow-xs'
                            : 'text-secondary hover:text-primary'
                        }`}
                      >
                        <input
                          className="sr-only"
                          type="radio"
                          name="appearance-conversation-width"
                          value={option.value}
                          aria-label={option.label}
                          checked={selected}
                          disabled={saving}
                          onChange={() => onConversationWidthChange(option.value)}
                        />
                        <span>{option.label}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            </section>

            {/* Card 4: Window Background + Transparency Strength (Desktop only; Web locks Solid) */}
            {!isWebClientEnvironment() ? (
              <section
                className="flex flex-col gap-4 rounded-card border border-border bg-surface-raised p-5"
                aria-labelledby="appearance-material-heading"
              >
                <div className="flex flex-wrap items-center justify-between gap-group">
                  <div className="min-w-0 flex-1">
                    <h2
                      id="appearance-material-heading"
                      className="text-body font-medium tracking-[-0.01em] text-primary"
                    >
                      {t('appearance.material.heading')}
                    </h2>
                    <p className="mt-0.5 text-caption text-secondary">{activeMaterialDesc}</p>
                  </div>
                  <div
                    className="inline-flex shrink-0 rounded-control border border-border-strong bg-surface-muted p-0.5"
                    role="radiogroup"
                    aria-labelledby="appearance-material-heading"
                  >
                    {materialOptions.map((option) => {
                      const selected = settings.windowMaterial === option.value
                      return (
                        <label
                          key={option.value}
                          className={`cursor-pointer rounded-md px-3 py-1 text-caption font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-focus has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 ${
                            selected
                              ? 'bg-surface-raised text-primary shadow-xs'
                              : 'text-secondary hover:text-primary'
                          }`}
                        >
                          <input
                            className="sr-only"
                            type="radio"
                            name="appearance-material"
                            value={option.value}
                            aria-label={option.label}
                            checked={selected}
                            disabled={saving}
                            onChange={() => onMaterialChange(option.value)}
                          />
                          <span>{option.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>

                {effective.restartRequired ? (
                  <output className="flex items-start gap-2 rounded-control border border-status-warning/30 bg-status-warning-muted px-3 py-2 text-caption text-status-warning-foreground">
                    <TriangleAlert
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0"
                      strokeWidth={1.85}
                    />
                    <span>
                      <strong className="font-medium">
                        {t('appearance.material.restart_required')}
                      </strong>{' '}
                      {t('appearance.material.restart_detail', {
                        material:
                          effective.windowMaterial === 'solid'
                            ? t('appearance.material.solid')
                            : t('appearance.material.translucent'),
                      })}
                    </span>
                  </output>
                ) : null}

                {fallbackMessage ? (
                  <output className="flex items-start gap-2 rounded-control border border-border bg-surface-muted px-3 py-2 text-caption text-secondary">
                    <Info
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0 text-tertiary"
                      strokeWidth={1.75}
                    />
                    <span>
                      <strong className="font-medium text-primary">
                        {t('appearance.material.using_solid')}
                      </strong>{' '}
                      {fallbackMessage}
                    </span>
                  </output>
                ) : null}

                <div
                  className={`flex flex-col gap-2.5 border-t border-border pt-4 transition-opacity ${
                    backgroundEffectActive ? '' : 'opacity-55'
                  }`}
                >
                  <div className="flex items-center justify-between gap-group">
                    <label
                      id="appearance-opacity-heading"
                      htmlFor="appearance-opacity"
                      className="text-body font-medium tracking-[-0.01em] text-primary"
                    >
                      {t('appearance.opacity.heading')}
                    </label>
                    <output
                      className="inline-flex h-5.5 items-center rounded-pill border border-border bg-surface-muted px-2 text-caption font-medium tabular-nums text-primary"
                      htmlFor="appearance-opacity"
                    >
                      {effectStrength}%
                    </output>
                  </div>
                  <input
                    id="appearance-opacity"
                    className="pact-range"
                    type="range"
                    min={0}
                    max={100}
                    value={effectStrength}
                    disabled={!backgroundEffectActive}
                    aria-labelledby="appearance-opacity-heading"
                    aria-describedby={
                      backgroundEffectActive ? undefined : 'appearance-opacity-help'
                    }
                    aria-valuetext={t('appearance.opacity.valuetext', { value: effectStrength })}
                    onInput={(event) => {
                      lastCommittedOpacity.current = undefined
                      onMaterialOpacityPreview(toMaterialOpacity(Number(event.currentTarget.value)))
                    }}
                    onPointerUp={(event) =>
                      commitOpacity(toMaterialOpacity(Number(event.currentTarget.value)))
                    }
                    onKeyUp={(event) => {
                      if (
                        event.key.startsWith('Arrow') ||
                        event.key === 'Home' ||
                        event.key === 'End'
                      ) {
                        commitOpacity(toMaterialOpacity(Number(event.currentTarget.value)))
                      }
                    }}
                    onBlur={(event) =>
                      commitOpacity(toMaterialOpacity(Number(event.currentTarget.value)))
                    }
                  />
                  <div className="flex justify-between gap-group text-[11.5px] text-tertiary">
                    <span>{t('appearance.opacity.subtle')}</span>
                    <span>{t('appearance.opacity.strong')}</span>
                  </div>
                  {!backgroundEffectActive ? (
                    <p id="appearance-opacity-help" className="text-caption text-secondary">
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
                </div>
              </section>
            ) : null}
          </>
        ) : null}
      </div>

      {settings && effective ? (
        <footer className="flex flex-wrap items-center justify-between gap-group border-t border-border pt-section">
          <div className="text-caption text-tertiary">
            {saveError ? (
              <p className="text-danger" role="alert">
                {saveError}
              </p>
            ) : (
              <output>{saving ? t('common.saving') : t('common.saved')}</output>
            )}
          </div>
          <button
            className="h-9 rounded-control border border-border-strong bg-surface-raised px-4 text-body font-medium text-primary hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-45"
            type="button"
            disabled={saving || defaultValues}
            onClick={onReset}
          >
            {t('appearance.restore_defaults')}
          </button>
        </footer>
      ) : null}
    </main>
  )
}
