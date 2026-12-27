import {
  ArrowLeft,
  BookOpen,
  Camera,
  Globe,
  Info,
  LoaderCircle,
  Palette,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

export type SettingsPage =
  | 'session-defaults'
  | 'agent-clis'
  | 'skills'
  | 'appearance'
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

  const navItemClass =
    'group flex min-h-8.5 w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-[13px] text-secondary transition-colors hover:bg-row-hover hover:text-primary data-[active=true]:bg-navigation-selected data-[active=true]:font-medium data-[active=true]:text-primary'

  return (
    <ScrollArea
      axis="y"
      inset="compact"
      className="h-full p-group"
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
          {localTelemetryEnabled ? (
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
        </nav>
      </div>
    </ScrollArea>
  )
}
