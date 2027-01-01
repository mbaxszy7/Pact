import {
  ArrowLeft,
  BookOpen,
  Camera,
  Globe,
  Info,
  Keyboard,
  LoaderCircle,
  Palette,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react'

import { isWebClientEnvironment } from '../../app/client-environment'
import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

export type SettingsPage =
  | 'session-defaults'
  | 'agent-clis'
  | 'skills'
  | 'appearance'
  | 'shortcuts'
  | 'remote-control'
  | 'local-telemetry'
  | 'updates'
  | null

interface SettingsNavigationProps {
  updateAvailable?: boolean
  agentClisAttention?: boolean
  remoteControlActive?: boolean
  localTelemetryEnabled?: boolean
  localTelemetryAnalyzingCount?: number
  settingsPage: Exclude<SettingsPage, null>
  onBackToApp: () => void
  onOpenSettings: (page: Exclude<SettingsPage, null>) => void
}

export function SettingsNavigation({
  settingsPage,
  updateAvailable,
  agentClisAttention,
  remoteControlActive,
  localTelemetryEnabled = false,
  localTelemetryAnalyzingCount = 0,
  onBackToApp,
  onOpenSettings,
}: SettingsNavigationProps): React.JSX.Element {
  const { t } = useI18n()
  const isWeb = isWebClientEnvironment()

  const navItemClass =
    'group flex min-h-8.5 w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-[13px] text-secondary transition-colors hover:bg-row-hover hover:text-primary data-[active=true]:bg-navigation-selected data-[active=true]:font-medium data-[active=true]:text-primary'

  return (
    <ScrollArea
      axis="y"
      inset="sidebar"
      className="h-full p-2"
      viewportClassName="flex min-h-full flex-col"
      data-pact-surface
    >
      <button
        className="flex min-h-8.5 w-full cursor-pointer items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[13px] font-medium text-primary transition-colors hover:bg-row-hover"
        type="button"
        onClick={onBackToApp}
      >
        <ArrowLeft aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
        {t('settings.nav.back_to_app')}
      </button>
      <div className="mt-3.5 border-t border-border pt-3.5">
        <h2 className="px-2.5 text-[11.5px] font-medium text-tertiary">
          {t('settings.nav.heading')}
        </h2>
        <nav className="mt-1.5 flex flex-col gap-0.5" aria-label={t('settings.nav.aria_label')}>
          {!isWeb ? (
            <>
              <button
                className={navItemClass}
                data-active={settingsPage === 'session-defaults'}
                aria-current={settingsPage === 'session-defaults' ? 'page' : undefined}
                type="button"
                onClick={() => onOpenSettings('session-defaults')}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <SlidersHorizontal
                    aria-hidden="true"
                    className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                    strokeWidth={1.75}
                  />
                  <span className="truncate">{t('settings.nav.default_session')}</span>
                </span>
              </button>
              <button
                className={navItemClass}
                data-active={settingsPage === 'agent-clis'}
                aria-current={settingsPage === 'agent-clis' ? 'page' : undefined}
                type="button"
                onClick={() => onOpenSettings('agent-clis')}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Terminal
                    aria-hidden="true"
                    className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                    strokeWidth={1.75}
                  />
                  <span className="truncate">{t('settings.nav.agent_clis')}</span>
                </span>
                {agentClisAttention ? (
                  <span
                    aria-label={t('settings.nav.agent_clis_attention_aria')}
                    className="size-1.5 shrink-0 rounded-full bg-status-warning-foreground"
                  />
                ) : null}
              </button>
              <button
                className={navItemClass}
                data-active={settingsPage === 'skills'}
                aria-current={settingsPage === 'skills' ? 'page' : undefined}
                type="button"
                onClick={() => onOpenSettings('skills')}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <BookOpen
                    aria-hidden="true"
                    className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                    strokeWidth={1.75}
                  />
                  <span className="truncate">{t('settings.nav.skills')}</span>
                </span>
              </button>
            </>
          ) : null}
          <button
            className={navItemClass}
            data-active={settingsPage === 'appearance'}
            aria-current={settingsPage === 'appearance' ? 'page' : undefined}
            type="button"
            onClick={() => onOpenSettings('appearance')}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Palette
                aria-hidden="true"
                className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                strokeWidth={1.75}
              />
              <span className="truncate">{t('settings.nav.appearance')}</span>
            </span>
          </button>
          <button
            className={navItemClass}
            data-active={settingsPage === 'shortcuts'}
            data-pact-settings-nav="shortcuts"
            aria-current={settingsPage === 'shortcuts' ? 'page' : undefined}
            type="button"
            onClick={() => onOpenSettings('shortcuts')}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Keyboard
                aria-hidden="true"
                className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                strokeWidth={1.75}
              />
              <span className="truncate">{t('settings.nav.shortcuts')}</span>
            </span>
          </button>
          <button
            className={navItemClass}
            data-active={settingsPage === 'remote-control'}
            aria-current={settingsPage === 'remote-control' ? 'page' : undefined}
            type="button"
            onClick={() => onOpenSettings('remote-control')}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Globe
                aria-hidden="true"
                className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                strokeWidth={1.75}
              />
              <span className="truncate">{t('settings.nav.remote_control')}</span>
            </span>
            {remoteControlActive ? (
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-status-ready-foreground"
              />
            ) : null}
          </button>
          {!isWeb && localTelemetryEnabled ? (
            <button
              className={navItemClass}
              data-active={settingsPage === 'local-telemetry'}
              data-pact-settings-nav="local-telemetry"
              aria-current={settingsPage === 'local-telemetry' ? 'page' : undefined}
              type="button"
              onClick={() => onOpenSettings('local-telemetry')}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Camera
                  aria-hidden="true"
                  className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                  strokeWidth={1.75}
                />
                <span className="truncate">{t('settings.nav.local_telemetry')}</span>
              </span>
              {localTelemetryAnalyzingCount > 0 ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-pill bg-status-info-muted px-2 py-0.5 text-[11px] font-medium leading-none text-status-info-foreground">
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-3 animate-spin"
                    strokeWidth={2}
                  />
                  <span>{t('settings.nav.local_telemetry_analyzing')}</span>
                </span>
              ) : null}
            </button>
          ) : null}
          {!isWeb ? (
            <button
              type="button"
              onClick={() => onOpenSettings('updates')}
              className={navItemClass}
              data-active={settingsPage === 'updates'}
              aria-current={settingsPage === 'updates' ? 'page' : undefined}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Info
                  aria-hidden="true"
                  className="size-[15px] shrink-0 text-tertiary group-data-[active=true]:text-focus"
                  strokeWidth={1.75}
                />
                <span className="truncate">{t('settings.nav.about_updates')}</span>
              </span>
              {updateAvailable ? (
                <span className="shrink-0 rounded-pill bg-status-info-muted px-2 py-0.5 text-caption font-medium leading-none text-status-info-foreground">
                  {t('settings.nav.update_badge')}
                </span>
              ) : null}
            </button>
          ) : null}
        </nav>
      </div>
    </ScrollArea>
  )
}

export function MobileSettingsHeader({
  settingsPage,
  localTelemetryEnabled = false,
  onBackToApp,
  onOpenSettings,
}: Pick<
  SettingsNavigationProps,
  'settingsPage' | 'localTelemetryEnabled' | 'onBackToApp' | 'onOpenSettings'
>): React.JSX.Element {
  const { t } = useI18n()
  const isWeb = isWebClientEnvironment()
  const pillClass =
    'shrink-0 cursor-pointer rounded-pill border border-transparent px-2.5 py-1 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary data-[active=true]:border-border data-[active=true]:bg-surface data-[active=true]:text-primary data-[active=true]:shadow-sheet'
  const items: Array<{ page: Exclude<SettingsPage, null>; label: string }> = [
    ...(!isWeb
      ? [
          { page: 'session-defaults' as const, label: t('settings.nav.default_session') },
          { page: 'agent-clis' as const, label: t('settings.nav.agent_clis') },
          { page: 'skills' as const, label: t('settings.nav.skills') },
        ]
      : []),
    { page: 'appearance', label: t('settings.nav.appearance') },
    { page: 'shortcuts', label: t('settings.nav.shortcuts') },
    { page: 'remote-control', label: t('settings.nav.remote_control') },
    ...(!isWeb && localTelemetryEnabled
      ? [{ page: 'local-telemetry' as const, label: t('settings.nav.local_telemetry') }]
      : []),
    ...(!isWeb ? [{ page: 'updates' as const, label: t('settings.nav.about_updates') }] : []),
  ]
  return (
    <div data-testid="mobile-settings-header" className="flex h-full min-w-0 items-center gap-2">
      <button
        type="button"
        onClick={onBackToApp}
        className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-xl px-2 text-caption font-medium text-primary hover:bg-row-hover"
      >
        <ArrowLeft aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.85} />
        <span>{t('settings.nav.back_to_app')}</span>
      </button>
      <nav
        aria-label={t('settings.nav.aria_label')}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1"
      >
        {items.map((item) => (
          <button
            key={item.page}
            type="button"
            className={pillClass}
            data-active={settingsPage === item.page}
            aria-current={settingsPage === item.page ? 'page' : undefined}
            onClick={() => onOpenSettings(item.page)}
          >
            {item.label}
          </button>
        ))}
      </nav>
    </div>
  )
}
