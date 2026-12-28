import { Globe, Laptop, ShieldAlert } from 'lucide-react'

import type { RemoteControlFlow } from '../../app/useRemoteControl'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

export function StartupLoadErrorView({
  message,
  disabled,
  onRetry,
}: {
  readonly message: string
  readonly disabled: boolean
  readonly onRetry: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <section className="flex h-full min-h-0 w-full flex-col bg-canvas text-primary">
      <header className="pact-titlebar h-12 shrink-0 bg-canvas">
        <div className="pact-titlebar-content flex h-full items-center px-section">
          <span className="text-body font-medium tracking-[-0.015em]">Pact</span>
        </div>
      </header>
      <main className="flex flex-1 items-center justify-center p-section">
        <div
          role="alert"
          data-pact-startup-load-error
          className="flex w-full max-w-md flex-col gap-3 rounded-card border border-danger/30 bg-surface-raised p-section shadow-xs"
        >
          <h1 className="text-subtitle font-medium text-primary">
            {t('agent_clis.startup_load_error_title')}
          </h1>
          <ScrollArea
            as="p"
            inset="compact"
            className="max-h-48"
            viewportClassName="m-0 break-words text-caption leading-relaxed text-secondary"
          >
            {message}
          </ScrollArea>
          <div className="flex justify-end">
            <button
              type="button"
              className="primary-action-button"
              disabled={disabled}
              onClick={onRetry}
            >
              {t('common.retry')}
            </button>
          </div>
        </div>
      </main>
    </section>
  )
}

export function WebNoHostOnboardingView({
  remoteControl,
  onOpenRemoteSettings,
}: {
  readonly remoteControl: RemoteControlFlow
  readonly onOpenRemoteSettings: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const relayConfigured = Boolean(remoteControl.status?.relayConfigured)
  const hosts = relayConfigured ? (remoteControl.status?.addedHosts ?? []) : []

  return (
    <div
      className="flex h-full min-h-0 flex-col items-center justify-center px-section py-spacious"
      data-pact-web-onboarding
    >
      <div className="flex w-full max-w-md flex-col gap-5 rounded-card border border-border bg-surface-raised p-6 shadow-xs">
        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-control border border-border bg-surface-muted text-focus">
            <Globe aria-hidden="true" className="size-5" strokeWidth={1.75} />
          </div>
          <div className="min-w-0">
            <h1 className="text-subtitle font-medium tracking-[-0.02em] text-primary">
              {t('web.onboarding.title')}
            </h1>
            <p className="mt-1 text-caption leading-relaxed text-secondary">
              {t('web.onboarding.description')}
            </p>
          </div>
        </div>

        {hosts.length > 0 ? (
          <div className="flex flex-col gap-2">
            <h2 className="text-caption font-medium text-secondary">
              {t('web.onboarding.saved_hosts_title')}
            </h2>
            <div className="flex flex-col gap-1.5">
              {hosts.map((host) => (
                <div
                  key={host.hostId}
                  className="flex items-center justify-between gap-3 rounded-control border border-border bg-surface px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Laptop
                      aria-hidden="true"
                      className="size-4 shrink-0 text-secondary"
                      strokeWidth={1.75}
                    />
                    <span className="truncate text-body font-medium text-primary">{host.name}</span>
                  </div>
                  <button
                    type="button"
                    disabled={remoteControl.busy}
                    onClick={() => void remoteControl.activateHost(host.hostId)}
                    className="primary-action-button h-7.5 px-3 text-caption"
                  >
                    {t('web.onboarding.connect_host')}
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onOpenRemoteSettings}
            className="primary-action-button h-9 px-4 text-body"
          >
            {relayConfigured
              ? t('web.onboarding.pair_button')
              : t('web.onboarding.configure_button')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function WebRemoteFirstUseNotice({
  hostName,
}: {
  readonly hostName: string
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <output
      data-pact-web-remote-first-use
      className="mx-group mt-group flex items-start gap-2.5 rounded-card border border-status-warning/30 bg-status-warning-muted px-3.5 py-2.5 text-caption text-status-warning-foreground"
    >
      <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={1.85} />
      <div className="min-w-0">
        <p className="font-medium">{t('web.remote_first_use.title')}</p>
        <p className="mt-0.5 leading-relaxed opacity-90">
          {t('web.remote_first_use.description', { name: hostName })}
        </p>
      </div>
    </output>
  )
}
