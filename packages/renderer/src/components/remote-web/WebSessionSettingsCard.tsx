import { Bell, Download, LogOut, ShieldAlert, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'

import { useI18n } from '../../i18n/LocaleProvider'

export function WebSessionSettingsCard(): React.JSX.Element | null {
  const { t } = useI18n()
  const webSession = typeof window !== 'undefined' ? window.pact?.webSession : undefined
  const [, setTick] = useState(0)
  const [busy, setBusy] = useState(false)
  const [confirmForget, setConfirmForget] = useState(false)

  useEffect(() => {
    if (!webSession?.onStateChanged) return undefined
    return webSession.onStateChanged(() => setTick((n) => n + 1))
  }, [webSession])

  if (!webSession) return null

  const authMode = webSession.getAuthMode()
  const temporary = webSession.isTemporaryDevice()
  const canInstall = webSession.canInstallPwa()
  const installed = webSession.isPwaInstalled()
  const iosSafari = webSession.isIosSafari()
  const notifSupported = webSession.notificationsSupported()
  const notifPerm = webSession.getNotificationPermission()
  const notifEnabled = webSession.isNotificationsEnabled()

  const handleInstall = async (): Promise<void> => {
    setBusy(true)
    try {
      await webSession.promptInstallPwa()
      setTick((n) => n + 1)
    } finally {
      setBusy(false)
    }
  }

  const handleToggleNotifications = async (): Promise<void> => {
    setBusy(true)
    try {
      await webSession.setNotificationsEnabled(!notifEnabled)
      setTick((n) => n + 1)
    } finally {
      setBusy(false)
    }
  }

  const handleSignOut = async (): Promise<void> => {
    setBusy(true)
    try {
      await webSession.signOut()
    } finally {
      setBusy(false)
    }
  }

  const handleForget = async (): Promise<void> => {
    setBusy(true)
    try {
      await webSession.forgetBrowser()
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="overflow-hidden rounded-card border border-border bg-surface-raised"
      aria-label={t('web.session.card_title')}
      data-pact-web-session-card
    >
      <div className="border-b border-border px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-body font-medium text-primary">{t('web.session.card_title')}</h2>
          {temporary ? (
            <span className="inline-flex h-5.5 items-center gap-1 rounded-pill bg-status-warning-muted px-2 text-[11.5px] font-medium text-status-warning-foreground">
              <ShieldAlert aria-hidden="true" className="size-3" strokeWidth={1.85} />
              <span>{t('web.session.temporary_badge')}</span>
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-caption leading-relaxed text-secondary">
          {temporary ? t('web.session.temporary_hint') : t('web.session.card_description')}
        </p>
      </div>

      <div className="flex flex-col divide-y divide-border">
        {canInstall || installed || iosSafari ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-body font-medium text-primary">{t('web.session.install_title')}</p>
              <p className="mt-0.5 text-caption text-secondary">
                {iosSafari && !installed
                  ? t('web.session.ios_install_hint')
                  : t('web.session.install_description')}
              </p>
            </div>
            {installed ? (
              <span className="inline-flex h-6 items-center rounded-pill bg-status-ready-muted px-2.5 text-caption font-medium text-status-ready-foreground">
                {t('web.session.installed_badge')}
              </span>
            ) : canInstall ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleInstall()}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface px-3 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-45"
              >
                <Download aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
                <span>{t('web.session.install_button')}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {notifSupported ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <Bell aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.85} />
                <p className="text-body font-medium text-primary">
                  {t('web.session.notifications_title')}
                </p>
              </div>
              <p className="mt-0.5 text-caption text-secondary">
                {notifPerm === 'denied'
                  ? t('web.session.notifications_denied')
                  : t('web.session.notifications_description')}
              </p>
            </div>
            <input
              type="checkbox"
              role="switch"
              aria-checked={notifEnabled}
              aria-label={t('web.session.notifications_title')}
              checked={notifEnabled}
              disabled={busy || notifPerm === 'denied'}
              onChange={() => void handleToggleNotifications()}
              className="size-4 cursor-pointer accent-focus"
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          {confirmForget ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-3">
              <p className="text-caption text-danger">{t('web.session.forget_browser_confirm')}</p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmForget(false)}
                  className="inline-flex h-8 cursor-pointer items-center rounded-control border border-border-strong bg-surface px-3 text-caption font-medium text-primary hover:bg-surface-muted"
                >
                  {t('remote_control.add_modal.cancel')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleForget()}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-danger px-3 text-caption font-medium text-white hover:opacity-90 disabled:opacity-45"
                >
                  <Trash2 aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
                  <span>{t('web.session.forget_browser')}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmForget(true)}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control px-2.5 text-caption font-medium text-danger hover:bg-danger-muted disabled:opacity-45"
              >
                <Trash2 aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
                <span>{t('web.session.forget_browser')}</span>
              </button>
              {authMode === 'password' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSignOut()}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface px-3 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-45"
                >
                  <LogOut aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
                  <span>{t('web.session.sign_out')}</span>
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
