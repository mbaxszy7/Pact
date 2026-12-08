import { ExternalLink, Info, RefreshCw, TriangleAlert } from 'lucide-react'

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

function PactBrandMark(): React.JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className="size-11 shrink-0 rounded-[11px] shadow-xs"
      viewBox="0 0 512 512"
      fill="none"
    >
      <rect width="512" height="512" rx="116" fill="#0f1720" />
      <path
        d="M164 376V184c0-40 32-72 72-72h24"
        stroke="#ebf5ff"
        strokeWidth="56"
        strokeLinecap="round"
      />
      <path
        d="M290 112c57 0 102 43 102 98s-45 98-102 98h-54"
        stroke="#a9dfc3"
        strokeWidth="56"
        strokeLinecap="round"
      />
    </svg>
  )
}

function formatPlatformSummary(appInfo: AppInfo | undefined): string {
  if (!appInfo) return 'Pact Desktop'
  const os =
    appInfo.platform === 'darwin'
      ? 'macOS'
      : appInfo.platform === 'win32'
        ? 'Windows'
        : appInfo.platform
  const arch =
    appInfo.arch === 'arm64' && appInfo.platform === 'darwin' ? 'Apple Silicon' : appInfo.arch
  return `${os} · ${arch} · Pact Desktop`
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
  const isNewer = Boolean(
    latest && currentVersion && isNewerRelease(currentVersion, latest.version),
  )
  const status: { label: string; tone: 'available' | 'ready' | 'neutral' } | null =
    state && !state.enabled
      ? { label: t('updates.status.local_build'), tone: 'neutral' }
      : message || !latest
        ? null
        : state?.updateAvailable
          ? { label: t('updates.status.available'), tone: 'available' }
          : isNewer
            ? { label: t('updates.status.newer'), tone: 'neutral' }
            : { label: t('updates.status.up_to_date'), tone: 'ready' }

  const statusPillClasses =
    status?.tone === 'available'
      ? 'bg-status-info-muted text-status-info-foreground'
      : status?.tone === 'ready'
        ? 'bg-status-ready-muted text-status-ready-foreground'
        : 'border border-border bg-surface-muted text-secondary'

  return (
    <main className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section py-spacious sm:px-spacious">
      <header className="border-b border-border pb-section">
        <h1 className="text-title font-medium tracking-[-0.025em] text-primary">
          {t('updates.title')}
        </h1>
        <p className="mt-group max-w-[68ch] text-body leading-relaxed text-secondary">
          {t('updates.subtitle')}
        </p>
      </header>

      <div className="flex flex-1 flex-col gap-5 py-section">
        {/* Card 1: Brand Identity + Version & Release Metadata */}
        <section
          className="flex flex-col gap-4 rounded-card border border-border bg-surface-raised p-5"
          aria-label={t('updates.version_aria')}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <PactBrandMark />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-subtitle font-medium tracking-[-0.02em] text-primary">
                    Pact
                  </h2>
                  {status ? (
                    <output
                      className={`inline-flex h-5.5 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${statusPillClasses}`}
                    >
                      {status.tone !== 'neutral' ? (
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                      ) : null}
                      <span>{status.label}</span>
                    </output>
                  ) : null}
                </div>
                <p className="mt-0.5 text-caption text-secondary">{t('updates.tagline')}</p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {state?.enabled ? (
                <button
                  type="button"
                  onClick={onCheck}
                  disabled={busy || state.checking}
                  className={
                    state.updateAvailable
                      ? 'inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45'
                      : 'inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-45'
                  }
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`size-3.5 ${state.checking ? 'motion-safe:animate-spin' : ''}`}
                    strokeWidth={1.75}
                  />
                  <span>{state.checking ? t('common.checking') : t('updates.check_button')}</span>
                </button>
              ) : null}
              <a
                href={latest?.url ?? PACT_RELEASES_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted"
              >
                <span>{t('updates.view_github')}</span>
                <ExternalLink
                  aria-hidden="true"
                  className="size-3.5 text-secondary"
                  strokeWidth={1.75}
                />
              </a>
            </div>
          </div>

          {message ? (
            <div
              className="flex items-start gap-2 rounded-control border border-danger/30 bg-danger-muted px-3 py-2 text-caption text-danger"
              role="alert"
            >
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={1.85}
              />
              <span className="min-w-0 flex-1">{message}</span>
              {!state?.preferencesReady ? (
                <button
                  type="button"
                  onClick={onRetry}
                  disabled={busy}
                  className="shrink-0 font-medium underline underline-offset-4 disabled:opacity-50"
                >
                  {t('updates.retry')}
                </button>
              ) : null}
            </div>
          ) : null}

          {state && !state.enabled ? (
            <div className="flex items-start gap-2 rounded-control border border-border bg-surface-muted px-3 py-2 text-caption text-secondary">
              <Info
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-tertiary"
                strokeWidth={1.75}
              />
              <span>{t('updates.official_only')}</span>
            </div>
          ) : null}

          <dl className="divide-y divide-border border-t border-border text-body">
            <div className="flex min-h-10.5 items-center justify-between gap-group py-2">
              <dt className="text-secondary">{t('updates.current_version')}</dt>
              <dd>
                <span className="inline-flex items-center rounded-md border border-code-border bg-code-surface px-2 py-0.5 font-mono text-[12px] font-medium tabular-nums text-code-foreground">
                  {currentVersion ? `v${currentVersion}` : '…'}
                </span>
              </dd>
            </div>
            {state?.enabled ? (
              <div className="flex min-h-10.5 items-center justify-between gap-group py-2">
                <dt className="text-secondary">{t('updates.latest_release')}</dt>
                <dd className="flex flex-wrap items-center justify-end gap-2 text-right">
                  {latest ? (
                    <>
                      <span
                        className={`inline-flex items-center rounded-md px-2 py-0.5 font-mono text-[12px] font-medium tabular-nums ${
                          state.updateAvailable
                            ? 'bg-status-info-muted text-status-info-foreground'
                            : 'border border-code-border bg-code-surface text-code-foreground'
                        }`}
                      >
                        v{latest.version}
                      </span>
                      <span className="text-caption tabular-nums text-tertiary">
                        <time dateTime={latest.publishedAt}>{formatDate(latest.publishedAt)}</time>
                      </span>
                    </>
                  ) : (
                    <span className="text-caption text-tertiary">{t('updates.not_checked')}</span>
                  )}
                </dd>
              </div>
            ) : null}
            {state?.enabled && state.checkedAt ? (
              <div className="flex min-h-10.5 items-center justify-between gap-group pt-2">
                <dt className="text-secondary">
                  {message ? t('updates.last_successful_check') : t('updates.last_checked')}
                </dt>
                <dd className="text-caption tabular-nums text-secondary">
                  <time dateTime={state.checkedAt}>{formatDate(state.checkedAt)}</time>
                </dd>
              </div>
            ) : null}
          </dl>
        </section>

        {/* Card 2: Automatic Update Preferences */}
        {state?.enabled ? (
          <section
            className="rounded-card border border-border bg-surface-raised p-5"
            aria-label={t('updates.preferences_aria')}
          >
            <div className="flex items-center justify-between gap-4">
              <label
                htmlFor="updates-auto-check"
                className={`min-w-0 flex-1 ${
                  busy || !state.preferencesReady
                    ? 'cursor-not-allowed opacity-55'
                    : 'cursor-pointer'
                }`}
              >
                <span className="block text-body font-medium tracking-[-0.01em] text-primary">
                  {t('updates.check_automatically')}
                </span>
                <span className="mt-0.5 block text-caption text-secondary">
                  {t('updates.check_automatically_desc')}
                </span>
              </label>
              <span className="relative inline-flex h-[22px] w-10 shrink-0 items-center">
                <input
                  id="updates-auto-check"
                  type="checkbox"
                  checked={state.autoCheck}
                  disabled={busy || !state.preferencesReady}
                  onChange={(event) => onAutoCheckChange(event.currentTarget.checked)}
                  className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                />
                <span
                  aria-hidden="true"
                  className="h-full w-full rounded-pill border border-border-strong bg-surface-muted transition-colors peer-checked:border-transparent peer-checked:bg-focus peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus peer-disabled:opacity-55"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute left-[3px] top-[3px] size-4 rounded-pill bg-white shadow-xs transition-transform peer-checked:translate-x-[18px]"
                />
              </span>
            </div>
          </section>
        ) : null}
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-group border-t border-border pt-section text-caption text-tertiary">
        <span className="tabular-nums">{formatPlatformSummary(appInfo)}</span>
        <span>MIT License</span>
      </footer>
    </main>
  )
}
