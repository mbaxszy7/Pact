import { LoaderCircle, LogOut, MessageSquare, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import type { NativeQuitState } from '@pact/contracts'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { NativeSessionState } from './NativeSessionState'

export function NativeQuitConfirmation({ state }: { state: NativeQuitState }): React.JSX.Element {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const pendingRef = useRef(false)
  const activeRef = useRef(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const headingId = useId()
  const descriptionId = useId()
  const confirming = state.phase === 'confirming'
  const canRespond = confirming && !pending
  const shownCount = state.sessions.length
  const onlyUnconfirmedWork =
    state.sessions.length > 0 &&
    state.activeCount === state.sessions.length &&
    state.sessions.every((session) => session.state === 'unsettled')
  useEffect(() => {
    activeRef.current = true
    const trigger = document.activeElement
    const dialog = dialogRef.current
    dialog?.showModal()
    if (cancelRef.current) cancelRef.current.focus()
    else dialog?.focus()
    return () => {
      activeRef.current = false
      dialog?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected && !trigger.closest('[inert]'))
        trigger.focus({ preventScroll: true })
    }
  }, [])

  const respond = async (decision: 'cancel' | 'exit'): Promise<void> => {
    if (!confirming || pendingRef.current) return
    pendingRef.current = true
    setPending(true)
    setError(undefined)
    let accepted = false
    try {
      const result = await window.pact.respondNativeQuit({
        operationId: state.operationId,
        decision,
      })
      accepted = result.ok
      if (activeRef.current && !result.ok) setError(result.error.message)
    } catch {
      if (activeRef.current) setError(t('native_ui.quit.error_confirm'))
    } finally {
      if (!accepted) {
        pendingRef.current = false
        if (activeRef.current) setPending(false)
      }
    }
  }

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className="pact-native-quit bg-surface-raised text-primary shadow-dialog"
      aria-labelledby={headingId}
      aria-describedby={descriptionId}
      aria-busy={pending || state.phase === 'closing' || state.phase === 'cancelling'}
      onCancel={(event) => {
        event.preventDefault()
        if (canRespond) void respond('cancel')
      }}
    >
      <div className="pact-native-quit-heading">
        <LogOut aria-hidden="true" className="size-5 text-secondary" strokeWidth={1.75} />
        <h2 id={headingId} className="text-subtitle font-medium">
          {confirming
            ? t('native_ui.quit.title_confirm')
            : state.phase === 'cancelling'
              ? t('native_ui.quit.title_cancelling')
              : state.phase === 'unconfirmed'
                ? t('native_ui.quit.title_unconfirmed')
                : t('native_ui.quit.title_closing')}
        </h2>
        {confirming ? (
          <button
            type="button"
            aria-label={t('native_ui.quit.cancel_aria')}
            disabled={!canRespond}
            onClick={() => void respond('cancel')}
            className="pact-native-close text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>
      <ScrollArea
        inset="compact"
        className="pact-native-quit-content"
        viewportClassName="pact-native-quit-content-body"
      >
        <p id={descriptionId} className="text-body text-secondary">
          {confirming
            ? state.unknown
              ? t('native_ui.quit.desc_unknown')
              : onlyUnconfirmedWork
                ? t('native_ui.quit.desc_unconfirmed_tasks')
                : t('native_ui.quit.desc_active')
            : state.phase === 'cancelling'
              ? t('native_ui.quit.desc_cancelling')
              : state.phase === 'unconfirmed'
                ? t('native_ui.quit.desc_unconfirmed')
                : t('native_ui.quit.desc_closing')}
        </p>
        {state.sessions.length ? (
          <ul
            className="pact-native-quit-sessions"
            aria-label={t('archive.confirm.affected_sessions_aria')}
          >
            {state.sessions.map((session) => (
              <li key={session.sessionId}>
                <MessageSquare
                  aria-hidden="true"
                  className="size-4 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span className="pact-native-session-name">
                  <span className="text-body">
                    {resolveDisplayTitle(session.title, session.titlePlaceholderKind, t)}
                  </span>
                  <span className="text-caption text-secondary">{session.projectName}</span>
                </span>
                <NativeSessionState state={session.state} />
              </li>
            ))}
          </ul>
        ) : null}
        {state.activeCount > shownCount ? (
          <p className="text-caption text-secondary">
            {t('native_ui.quit.more_operations', { count: state.activeCount - shownCount })}
          </p>
        ) : null}
        {state.message && !confirming && state.phase !== 'unconfirmed' ? (
          <p className="text-body text-secondary">{state.message}</p>
        ) : null}
        {error ? (
          <p className="text-body text-danger" role="alert">
            {error}
          </p>
        ) : null}
        {confirming ? (
          <p className="text-caption text-secondary">{t('native_ui.quit.tray_hint')}</p>
        ) : null}
      </ScrollArea>
      <div className="pact-native-quit-actions">
        {confirming ? (
          <>
            <button
              ref={cancelRef}
              type="button"
              disabled={!canRespond}
              onClick={() => void respond('cancel')}
              className="h-9 rounded-control px-panel text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={!canRespond}
              onClick={() => void respond('exit')}
              className="pact-native-quit-exit h-9 rounded-control bg-danger px-panel text-body font-medium disabled:cursor-wait disabled:opacity-60"
            >
              {t('native_ui.quit.cta_exit')}
            </button>
          </>
        ) : (
          <output className="pact-native-quit-progress text-body text-secondary">
            <LoaderCircle
              aria-hidden="true"
              className="size-4 session-activity-spin"
              strokeWidth={1.75}
            />
            {state.phase === 'cancelling'
              ? t('native_ui.quit.progress_cancelling')
              : state.phase === 'unconfirmed'
                ? t('native_ui.quit.progress_waiting')
                : t('native_ui.quit.progress_exiting')}
          </output>
        )}
      </div>
    </dialog>
  )
}
