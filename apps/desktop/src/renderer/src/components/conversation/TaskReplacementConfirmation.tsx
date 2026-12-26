import { X } from 'lucide-react'
import { useEffect, useId, useRef } from 'react'

import { agentDisplayName, type CollaborationTask, type RuntimeAgentId } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

interface TaskReplacementConfirmationProps {
  task: CollaborationTask
  command: 'plan' | 'build' | 'review'
  running: boolean
  actor: RuntimeAgentId
  actorLabel?: string | undefined
  summary?: string | undefined
  unreviewedChanges: boolean
  busy: boolean
  disabled: boolean
  suspended: boolean
  error?: string | undefined
  onCancel: () => void
  onConfirm: () => void
}

/** One application dialog; owns show/close/focus while the parent owns draft and Send. */
export function TaskReplacementConfirmation({
  task,
  command,
  running,
  actor,
  actorLabel,
  summary,
  unreviewedChanges,
  busy,
  disabled,
  suspended,
  error,
  onCancel,
  onConfirm,
}: TaskReplacementConfirmationProps): React.JSX.Element {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const pausedFocus = useRef<HTMLElement | undefined>(undefined)
  const headingId = useId()
  const descriptionId = useId()
  useEffect(() => {
    const element = dialogRef.current
    if (suspended) {
      element?.close()
      return undefined
    }
    element?.showModal()
    const paused = pausedFocus.current
    if (paused?.isConnected && element?.contains(paused)) paused.focus({ preventScroll: true })
    else cancelRef.current?.focus()
    return () => {
      if (
        document.activeElement instanceof HTMLElement &&
        element?.contains(document.activeElement)
      )
        pausedFocus.current = document.activeElement
      element?.close()
    }
  }, [suspended])
  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className="pact-task-replacement-confirmation bg-surface-raised text-primary shadow-dialog"
      aria-labelledby={headingId}
      aria-describedby={descriptionId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onCancel()
      }}
    >
      <div className="pact-archive-heading">
        <h2 id={headingId} className="text-subtitle font-medium">
          {running
            ? t('conversation.replacement.title_queue')
            : t('conversation.replacement.title_replace')}
        </h2>
        <button
          type="button"
          aria-label={t('conversation.replacement.cancel_aria')}
          disabled={busy}
          onClick={onCancel}
          className="pact-archive-close text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </div>
      <ScrollArea
        inset="compact"
        className="pact-archive-content"
        viewportClassName="pact-archive-content-body"
      >
        <p className="pact-archive-target text-body font-medium">
          {t('conversation.replacement.current_task', { kind: task.kind })}
          {task.task ? ` · ${task.task}` : ''}
        </p>
        <div id={descriptionId} className="space-y-2 text-body text-secondary">
          {running ? (
            <p>
              {t(
                unreviewedChanges
                  ? 'conversation.replacement.running_unreviewed'
                  : 'conversation.replacement.running_end',
                { actor: actorLabel ?? agentDisplayName(actor) },
              )}
            </p>
          ) : (
            <>
              <p>{summary}</p>
              <p>{t('conversation.replacement.replace_desc')}</p>
            </>
          )}
        </div>
        {error ? (
          <p role="alert" className="pact-archive-error text-body text-danger">
            {error}
          </p>
        ) : null}
      </ScrollArea>
      <div className="pact-archive-actions">
        <button
          ref={cancelRef}
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="h-9 rounded-control border border-border bg-surface-muted px-panel text-body font-medium text-primary hover:bg-surface-raised disabled:opacity-45"
        >
          {t('conversation.replacement.keep_current')}
        </button>
        <button
          type="button"
          disabled={busy || disabled}
          onClick={onConfirm}
          className="h-9 rounded-control bg-surface-inverse px-panel text-body font-medium text-inverse disabled:cursor-wait disabled:opacity-60"
        >
          {busy
            ? running
              ? t('conversation.replacement.queueing')
              : t('conversation.delegation.starting')
            : running
              ? t('conversation.replacement.queue_new')
              : t('conversation.replacement.replace_start', { command })}
        </button>
      </div>
    </dialog>
  )
}
