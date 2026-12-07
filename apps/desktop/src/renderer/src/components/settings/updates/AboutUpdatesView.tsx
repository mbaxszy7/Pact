import { ExternalLink, RefreshCw } from 'lucide-react'

import { PACT_RELEASES_URL, isNewerRelease, type AppInfo, type UpdateState } from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'

interface Props {
  appInfo: AppInfo | undefined
  state: UpdateState | undefined
  busy: boolean
  error: string | undefined
  onCheck: () => void
  onRetry: () => void
  onAutoCheckChange: (value: boolean) => void
}

export function AboutUpdatesView({
  appInfo,
  state,
  busy,
  error,
  onCheck,
  onRetry,
  onAutoCheckChange,
}: Props): React.JSX.Element {
  const { t, formatters } = useI18n()
  const formatDate = (value: string): string =>
    formatters.formatDate(new Date(value), { dateStyle: 'medium' })

  const latest = state?.enabled ? state.latest : null
  const message = error ?? state?.error
  const currentVersion = appInfo?.version ?? state?.currentVersion
  const status =
    message || !latest
      ? null
      : state?.updateAvailable
        ? t('updates.status.available')
        : currentVersion && isNewerRelease(currentVersion, latest.version)
          ? t('updates.status.newer')
          : t('updates.status.up_to_date')

  return (
    <main className="mx-auto flex min-h-full w-full max-w-[52rem] flex-col p-section sm:p-spacious">
      <header className="border-b border-border pb-section">
        <h2 className="text-title font-medium tracking-[-0.025em] text-primary">
          {t('updates.title')}
        </h2>
      </header>
      <section className="mt-section" aria-label={t('updates.version_aria')}>
        <div className="flex flex-wrap items-baseline justify-between gap-group">
          <h3 className="text-subtitle font-medium text-primary">Pact</h3>
          {status ? (
            <output
              className={`text-caption ${state?.updateAvailable ? 'font-medium text-focus' : 'text-secondary'}`}
            >
              {status}
            </output>
          ) : null}
        </div>
        <dl className="mt-group divide-y divide-border border-y border-border text-body">
          <div className="flex min-h-12 items-center justify-between gap-group py-group">
            <dt className="text-secondary">{t('updates.current_version')}</dt>
            <dd className="font-medium tabular-nums text-primary">{currentVersion ?? '…'}</dd>
          </div>
          {state?.enabled ? (
            <div className="flex min-h-12 items-baseline justify-between gap-group py-group">
              <dt className="text-secondary">{t('updates.latest_release')}</dt>
              <dd className="text-right text-primary">
                <span className="font-medium tabular-nums">
                  {latest?.version ?? t('updates.not_checked')}
                </span>
                {latest ? (
                  <span className="ml-group text-caption text-secondary">
                    <time dateTime={latest.publishedAt}>{formatDate(latest.publishedAt)}</time>
                  </span>
                ) : null}
              </dd>
            </div>
          ) : null}
        </dl>
        {state && !state.enabled ? (
          <p className="mt-group text-caption text-secondary">{t('updates.official_only')}</p>
        ) : null}
        <div className="mt-section flex flex-wrap items-center gap-group">
          {state?.enabled ? (
            <button
              type="button"
              onClick={onCheck}
              disabled={busy || state.checking}
              className="inline-flex h-9 items-center gap-2 rounded-control border border-border bg-surface-raised px-4 text-body font-medium text-primary hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw
                aria-hidden="true"
                className={`size-4 ${state.checking ? 'motion-safe:animate-spin' : ''}`}
                strokeWidth={1.75}
              />
              {state.checking ? t('common.checking') : t('updates.check_button')}
            </button>
          ) : null}
          <a
            href={latest?.url ?? PACT_RELEASES_URL}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-9 items-center gap-1.5 text-body font-medium text-focus underline decoration-current/40 underline-offset-4 hover:decoration-current"
          >
            {t('updates.view_github')}{' '}
            <ExternalLink aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </a>
        </div>
        {message ? (
          <div className="mt-group text-caption text-secondary" role="alert">
            <span>{message}</span>{' '}
            {!state?.preferencesReady ? (
              <button
                type="button"
                onClick={onRetry}
                disabled={busy}
                className="font-medium text-focus underline underline-offset-4"
              >
                {t('updates.retry')}
              </button>
            ) : null}
          </div>
        ) : null}
        {state?.enabled && state.checkedAt ? (
          <p className="mt-group text-caption text-tertiary">
            {message ? t('updates.last_successful_check') : t('updates.last_checked')}{' '}
            <time dateTime={state.checkedAt}>{formatDate(state.checkedAt)}</time>
          </p>
        ) : null}
      </section>
      {state?.enabled ? (
        <section
          className="mt-spacious border-t border-border pt-section"
          aria-label={t('updates.preferences_aria')}
        >
          <label className="flex min-h-9 cursor-pointer items-center justify-between gap-group text-body text-primary has-[:disabled]:cursor-not-allowed">
            {t('updates.check_automatically')}
            <input
              type="checkbox"
              checked={state.autoCheck}
              disabled={busy || !state.preferencesReady}
              onChange={(event) => onAutoCheckChange(event.currentTarget.checked)}
              className="size-4 accent-focus"
            />
          </label>
        </section>
      ) : null}
    </main>
  )
}
