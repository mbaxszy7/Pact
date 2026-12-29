import type { FormEvent } from 'react'

import { useEffect, useState } from 'react'

import type { LocalePreference, SupportedUiLocale } from '@pact/contracts'

import { createI18n } from '@pact/i18n/renderer'

import { loginWithPassword, type WebAuthSessionState } from './auth-client.js'

function PactLogoMark() {
  return (
    <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--pact-border-strong)] bg-[var(--pact-surface)] shadow-sm">
      <img src="/icons/favicon.svg" alt="" className="h-7 w-7" />
    </div>
  )
}

export function SignInView(props: {
  readonly locale: SupportedUiLocale
  readonly localePreference: LocalePreference
  readonly onChangeLocale: (next: SupportedUiLocale) => void
  readonly persistentCryptoKeySupported: boolean
  readonly onAuthenticated: (session: WebAuthSessionState) => void
  readonly fetchImpl?: typeof fetch | undefined
}) {
  const { locale, persistentCryptoKeySupported, onAuthenticated, onChangeLocale, fetchImpl } = props
  const { t } = createI18n(locale)

  const [password, setPassword] = useState('')
  const [trustBrowser, setTrustBrowser] = useState(persistentCryptoKeySupported)
  const [submitting, setSubmitting] = useState(false)
  const [staticErrorText, setStaticErrorText] = useState<string | null>(null)
  const [retrySeconds, setRetrySeconds] = useState<number>(0)

  const effectiveTrustBrowser = persistentCryptoKeySupported && trustBrowser

  useEffect(() => {
    if (retrySeconds <= 0) return undefined
    const timer = window.setInterval(() => {
      setRetrySeconds((prev) => (prev <= 1 ? 0 : prev - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [retrySeconds])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (submitting || !password || retrySeconds > 0) return
    setSubmitting(true)
    setStaticErrorText(null)
    const rememberDevice = effectiveTrustBrowser
    const res = await loginWithPassword(password, rememberDevice, fetchImpl)
    setSubmitting(false)
    if (res.ok) {
      setPassword('')
      setRetrySeconds(0)
      onAuthenticated(res.session)
      return
    }
    if (res.code === 'RATE_LIMITED') {
      const secs = res.retryAfterSeconds ?? 60
      setRetrySeconds(secs)
      return
    }
    if (res.code === 'INVALID_CREDENTIALS') {
      setStaticErrorText(t('web.auth.error_invalid'))
      return
    }
    setStaticErrorText(t('web.auth.error_generic'))
  }

  const displayedError =
    retrySeconds > 0 ? t('web.auth.error_rate_limited', { seconds: retrySeconds }) : staticErrorText

  return (
    <div className="h-full w-full overflow-y-auto bg-[var(--pact-canvas)] px-4 py-6 text-[var(--pact-text-primary)] sm:py-8">
      <div className="mx-auto flex min-h-full w-full max-w-md items-center justify-center">
        <div className="w-full rounded-2xl border border-[var(--pact-border-strong)] bg-[var(--pact-surface-raised)] p-5 shadow-2xl sm:p-7">
          <div className="mb-6 flex items-start justify-between gap-4">
            <PactLogoMark />
            <label className="flex items-center gap-2 text-xs text-[var(--pact-text-secondary)]">
              <span>{t('web.auth.language_label')}</span>
              <select
                aria-label={t('web.auth.language_label')}
                value={locale}
                onChange={(event) =>
                  onChangeLocale(event.target.value === 'zh-Hans' ? 'zh-Hans' : 'en')
                }
                className="rounded-lg border border-[var(--pact-border-strong)] bg-[var(--pact-surface)] px-2.5 py-1 text-base text-[var(--pact-text-primary)] outline-none focus:border-[var(--pact-focus)] sm:text-xs"
              >
                <option value="en">English</option>
                <option value="zh-Hans">简体中文</option>
              </select>
            </label>
          </div>

          <h1 className="text-xl font-semibold tracking-tight text-[var(--pact-text-primary)]">
            {t('web.auth.title')}
          </h1>
          <p className="mt-1.5 text-sm leading-relaxed text-[var(--pact-text-secondary)]">
            {t('web.auth.subtitle')}
          </p>

          <form onSubmit={(event) => void handleSubmit(event)} className="mt-6 space-y-4">
            <div>
              <label
                htmlFor="pact-web-password"
                className="mb-1.5 block text-xs font-medium text-[var(--pact-text-secondary)]"
              >
                {t('web.auth.password_label')}
              </label>
              <input
                id="pact-web-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={t('web.auth.password_placeholder')}
                disabled={submitting}
                className="w-full rounded-xl border border-[var(--pact-border-strong)] bg-[var(--pact-surface)] px-3.5 py-2.5 text-base text-[var(--pact-text-primary)] placeholder:text-[var(--pact-text-tertiary)] outline-none transition focus:border-[var(--pact-focus)] sm:text-sm"
              />
            </div>

            <div className="rounded-xl border border-[var(--pact-border)] bg-[var(--pact-surface)] p-3">
              <div className="flex items-start gap-2.5 text-sm">
                <input
                  id="pact-web-trust-browser"
                  type="checkbox"
                  checked={effectiveTrustBrowser}
                  disabled={!persistentCryptoKeySupported || submitting}
                  onChange={(event) => setTrustBrowser(event.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-[var(--pact-border-strong)] accent-[var(--pact-focus)]"
                />
                <label htmlFor="pact-web-trust-browser" className="flex cursor-pointer flex-col">
                  <span className="font-medium text-[var(--pact-text-primary)]">
                    {t('web.auth.trust_browser')}
                  </span>
                  <span className="mt-0.5 text-xs text-[var(--pact-text-secondary)]">
                    {persistentCryptoKeySupported
                      ? t('web.auth.trust_browser_hint')
                      : t('web.auth.trust_browser_unavailable')}
                  </span>
                </label>
              </div>
            </div>

            {displayedError ? (
              <div
                role="alert"
                className="rounded-xl border border-[var(--pact-danger)]/40 bg-[var(--pact-danger-muted)] px-3.5 py-2.5 text-xs text-[var(--pact-status-danger-foreground)]"
              >
                {displayedError}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={submitting || !password || retrySeconds > 0}
              className="w-full rounded-xl bg-[var(--pact-surface-inverse)] px-4 py-2.5 text-sm font-medium text-[var(--pact-text-inverse)] shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? t('web.auth.signing_in') : t('web.auth.submit')}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}

export function WebCapabilityErrorView(props: {
  readonly locale: SupportedUiLocale
  readonly secureContext: boolean
}) {
  const { t } = createI18n(props.locale)
  return (
    <div className="flex min-h-full w-full items-center justify-center bg-[var(--pact-canvas)] px-4 py-8 text-[var(--pact-text-primary)]">
      <div className="w-full max-w-md rounded-2xl border border-[var(--pact-status-warning)]/40 bg-[var(--pact-surface-raised)] p-7 shadow-2xl">
        <PactLogoMark />
        <h1 className="mt-5 text-lg font-semibold">{t('web.capability.title')}</h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--pact-text-secondary)]">
          {props.secureContext
            ? t('web.capability.crypto_unsupported')
            : t('web.capability.insecure_context')}
        </p>
      </div>
    </div>
  )
}

export function WebTabTakeoverGate(props: {
  readonly locale: SupportedUiLocale
  readonly onTakeOver: () => void
}) {
  const { t } = createI18n(props.locale)
  return (
    <div className="flex min-h-full w-full items-center justify-center bg-[var(--pact-canvas)] px-4 py-8 text-[var(--pact-text-primary)]">
      <div className="w-full max-w-md rounded-2xl border border-[var(--pact-border-strong)] bg-[var(--pact-surface-raised)] p-7 shadow-2xl">
        <PactLogoMark />
        <h1 className="mt-5 text-lg font-semibold">{t('web.tab_lock.title')}</h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--pact-text-secondary)]">
          {t('web.tab_lock.description')}
        </p>
        <button
          type="button"
          onClick={props.onTakeOver}
          className="mt-6 w-full rounded-xl bg-[var(--pact-surface-inverse)] px-4 py-2.5 text-sm font-medium text-[var(--pact-text-inverse)] transition hover:opacity-90"
        >
          {t('web.tab_lock.use_here')}
        </button>
      </div>
    </div>
  )
}
