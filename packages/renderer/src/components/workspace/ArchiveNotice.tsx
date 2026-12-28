import {
  Archive,
  ChevronDown,
  CircleAlert,
  CircleHelp,
  Folder,
  LoaderCircle,
  MessageSquare,
  X,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import type { WorkspaceArchivePreview, WorkspaceArchiveReceipt } from '@pact/contracts'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

export const ARCHIVE_RESULT_LIMIT = 50
const ARCHIVE_RESULT_PAGE_SIZE = 10

export type ArchivedItem =
  | { kind: 'session'; id: string; title: string; projectId: string }
  | { kind: 'project'; id: string; title: string }

export interface ArchiveResult {
  id: string
  item: ArchivedItem
  state: 'archived' | 'failed' | 'unresolved'
  hostKey?: string
  sidebarRemoved?: true
  worktreeRemoved?: true
  preview?: WorkspaceArchivePreview
  receipt?: WorkspaceArchiveReceipt
  message?: string
  actionError?: string
}

export interface ArchiveAction {
  id: string
  kind: 'preparing' | 'archiving' | 'restoring' | 'checking' | 'removing'
}

interface ArchiveNoticeProps {
  results: ArchiveResult[]
  action: ArchiveAction | undefined
  blocked: boolean
  onUndo: (result: ArchiveResult) => void
  onCheck: (result: ArchiveResult) => void
  onReview: (result: ArchiveResult) => void
  onDismiss: (id?: string) => void
}

export function ArchiveNotice({
  results,
  action,
  blocked,
  onUndo,
  onCheck,
  onReview,
  onDismiss,
}: ArchiveNoticeProps): React.JSX.Element {
  const { t, tKey } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [detailId, setDetailId] = useState<string>()
  const [pageIndex, setPageIndex] = useState(0)
  const listId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const removalUndoRef = useRef<HTMLButtonElement>(null)
  const noticeRef = useRef<HTMLElement>(null)
  const focusedResultRef = useRef<string | undefined>(undefined)
  const archived = results.filter((result) => result.state === 'archived').length
  const removals = results.filter((result) => result.sidebarRemoved)
  const recentRemoval = removals[0]
  const failed = results.filter(
    (result) => result.state === 'failed' && !result.sidebarRemoved,
  ).length
  const unresolved = results.filter((result) => result.state === 'unresolved').length
  const summary = [
    archived ? t('archive.notice.summary_archived', { count: archived }) : undefined,
    removals.length ? t('archive.notice.summary_removed', { count: removals.length }) : undefined,
    failed ? t('archive.notice.summary_failed', { count: failed }) : undefined,
    unresolved ? t('archive.notice.summary_check', { count: unresolved }) : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
  const pageCount = Math.ceil(results.length / ARCHIVE_RESULT_PAGE_SIZE)
  const page = Math.min(pageIndex, pageCount - 1)
  const visible = results.slice(
    page * ARCHIVE_RESULT_PAGE_SIZE,
    (page + 1) * ARCHIVE_RESULT_PAGE_SIZE,
  )
  useEffect(() => {
    if (recentRemoval?.id && document.activeElement === document.body)
      (removalUndoRef.current ?? toggleRef.current)?.focus()
  }, [recentRemoval?.id])
  useEffect(() => {
    if (
      focusedResultRef.current &&
      !results.some((result) => result.id === focusedResultRef.current)
    ) {
      focusedResultRef.current = undefined
      if (document.activeElement === document.body) toggleRef.current?.focus()
    }
  }, [results])
  useEffect(() => {
    const notice = noticeRef.current
    if (!expanded || !notice) return undefined
    const collapse = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setExpanded(false)
      toggleRef.current?.focus()
    }
    notice.addEventListener('keydown', collapse)
    return () => notice.removeEventListener('keydown', collapse)
  }, [expanded])
  return (
    <section
      ref={noticeRef}
      className="pact-archive-notice bg-surface-raised text-primary shadow-dialog"
      aria-label={t('archive.notice.aria')}
    >
      <div className="pact-archive-notice-heading">
        <Archive aria-hidden="true" className="size-4 shrink-0 text-secondary" strokeWidth={1.75} />
        <output
          className="pact-archive-summary text-caption font-medium"
          aria-live="polite"
          aria-atomic="true"
        >
          {summary}
        </output>
        {!expanded && recentRemoval ? (
          <button
            ref={removalUndoRef}
            type="button"
            className="pact-archive-notice-button text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-55"
            aria-label={t('archive.notice.undo_removal_aria', {
              title: resolveDisplayTitle(
                recentRemoval.item.title,
                recentRemoval.preview?.titlePlaceholderKind,
                t,
              ),
            })}
            disabled={blocked}
            onClick={() => onUndo(recentRemoval)}
          >
            {action?.id === recentRemoval.id && action.kind === 'restoring'
              ? t('archive.notice.restoring')
              : t('common.undo')}
          </button>
        ) : null}
        <button
          ref={toggleRef}
          className="pact-archive-notice-button text-caption text-primary hover:bg-surface-muted"
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => {
            setExpanded(!expanded)
            if (!expanded) setPageIndex(0)
          }}
        >
          {expanded ? t('archive.notice.hide') : t('archive.notice.view')}
          <ChevronDown
            aria-hidden="true"
            className={`size-3.5 ${expanded ? 'rotate-180' : ''}`}
            strokeWidth={1.75}
          />
        </button>
        <button
          className="pact-archive-notice-icon text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
          type="button"
          aria-label={t('archive.notice.dismiss_aria')}
          title={
            unresolved
              ? t('archive.notice.dismiss_title_unresolved')
              : t('archive.notice.dismiss_title')
          }
          disabled={blocked || results.length === unresolved}
          onClick={() => onDismiss()}
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </div>
      {!expanded && recentRemoval?.actionError ? (
        <p className="mx-panel mb-group break-words text-caption text-danger" role="alert">
          {recentRemoval.actionError}
        </p>
      ) : null}
      <div id={listId} hidden={!expanded} className="pact-archive-notice-expanded">
        <ScrollArea
          as="ul"
          inset="compact"
          className="pact-archive-result-list"
          viewportClassName="pact-archive-result-list-viewport"
          aria-label={t('archive.notice.items_aria')}
        >
          {visible.map((result) => {
            const subject =
              result.item.kind === 'session'
                ? t('archive.subject.session')
                : t('archive.subject.project')
            const KindIcon = result.item.kind === 'session' ? MessageSquare : Folder
            const active = action?.id === result.id ? action.kind : undefined
            const canUndo =
              (result.state === 'archived' && !result.worktreeRemoved) || result.sidebarRemoved
            const detailsOpen = detailId === result.id && result.state !== 'archived'
            const detailDomId = `${listId}-${result.id}`
            const tasks = result.preview?.tasks ?? []
            const itemTitle = resolveDisplayTitle(
              result.item.title,
              result.preview?.titlePlaceholderKind,
              t,
            )
            const receiptMessage = result.receipt?.messageKey
              ? (tKey(result.receipt.messageKey, result.receipt.messageParams) ??
                result.receipt.message)
              : result.receipt?.message
            return (
              <li
                key={result.id}
                onFocusCapture={() => {
                  focusedResultRef.current = result.id
                }}
              >
                <div className="pact-archive-result-row">
                  <KindIcon
                    aria-hidden="true"
                    className="size-4 shrink-0 text-secondary"
                    strokeWidth={1.75}
                  />
                  <div className="pact-archive-result-label">
                    <p className="text-body font-medium">{itemTitle}</p>
                    <p className="pact-archive-result-status text-caption text-secondary">
                      {subject}
                      <span aria-hidden="true">·</span>
                      {result.state === 'failed' && !result.sidebarRemoved ? (
                        <CircleAlert
                          aria-hidden="true"
                          className="size-3 text-danger"
                          strokeWidth={1.75}
                        />
                      ) : result.state === 'unresolved' ? (
                        <CircleHelp
                          aria-hidden="true"
                          className="size-3 text-status-warning-foreground"
                          strokeWidth={1.75}
                        />
                      ) : null}
                      <span
                        className={
                          result.state === 'failed' && !result.sidebarRemoved
                            ? 'text-danger'
                            : result.state === 'unresolved'
                              ? 'text-status-warning-foreground'
                              : undefined
                        }
                      >
                        {result.sidebarRemoved
                          ? t('archive.notice.status_removed')
                          : result.state === 'archived'
                            ? result.worktreeRemoved
                              ? t('archive.notice.status_archived_wt_removed')
                              : result.preview?.worktree
                                ? t('archive.notice.status_archived_wt_kept')
                                : t('archive.notice.status_archived')
                            : result.state === 'failed'
                              ? t('archive.notice.status_failed')
                              : t('archive.notice.status_unconfirmed')}
                      </span>
                      {result.sidebarRemoved && result.state === 'unresolved' ? (
                        <span className="text-status-warning-foreground">
                          {t('archive.notice.hidden_unconfirmed')}
                        </span>
                      ) : null}
                    </p>
                  </div>
                  {result.state === 'archived' && result.worktreeRemoved ? (
                    <span className="px-2 text-caption text-tertiary">
                      {t('archive.notice.undo_unavailable')}
                    </span>
                  ) : (
                    <button
                      className="pact-archive-notice-button pact-archive-result-action text-caption font-medium text-primary hover:bg-surface-muted disabled:cursor-wait disabled:opacity-55"
                      type="button"
                      disabled={blocked}
                      aria-label={
                        result.sidebarRemoved
                          ? t('archive.notice.undo_removal_aria', { title: itemTitle })
                          : result.state === 'archived'
                            ? t('archive.notice.undo_archive_aria', { title: itemTitle })
                            : result.state === 'failed'
                              ? t('archive.notice.view_failure_aria', { title: itemTitle })
                              : t('archive.notice.check_status_aria', { title: itemTitle })
                      }
                      {...(result.state === 'failed' && !canUndo
                        ? { 'aria-expanded': detailsOpen, 'aria-controls': detailDomId }
                        : {})}
                      onClick={() => {
                        if (canUndo) onUndo(result)
                        else if (result.state === 'unresolved') onCheck(result)
                        else setDetailId(detailsOpen ? undefined : result.id)
                      }}
                    >
                      {active ? (
                        <LoaderCircle
                          aria-hidden="true"
                          className="size-3.5 session-activity-spin"
                          strokeWidth={1.75}
                        />
                      ) : null}
                      {active === 'restoring'
                        ? t('archive.notice.restoring')
                        : active === 'checking'
                          ? t('common.checking')
                          : active === 'preparing' || active === 'archiving'
                            ? t('archive.notice.working')
                            : canUndo
                              ? t('common.undo')
                              : result.state === 'failed'
                                ? t('archive.notice.view_reason')
                                : t('archive.confirm.cta_check_status')}
                    </button>
                  )}
                  {result.state !== 'unresolved' ? (
                    <button
                      className="pact-archive-notice-icon text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
                      type="button"
                      aria-label={t('archive.notice.dismiss_item_aria', { title: itemTitle })}
                      disabled={blocked}
                      onClick={() => onDismiss(result.id)}
                    >
                      <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    </button>
                  ) : (
                    <span className="pact-archive-notice-icon" aria-hidden="true" />
                  )}
                </div>
                {result.state === 'unresolved' ? (
                  <button
                    className="pact-archive-details-toggle text-caption text-secondary hover:text-primary"
                    type="button"
                    aria-expanded={detailsOpen}
                    aria-controls={detailDomId}
                    onClick={() => setDetailId(detailsOpen ? undefined : result.id)}
                  >
                    {detailsOpen
                      ? t('archive.notice.hide_details')
                      : t('archive.notice.view_details')}
                  </button>
                ) : null}
                <div id={detailDomId} hidden={!detailsOpen} className="pact-archive-result-detail">
                  <p className="text-body text-secondary">
                    {result.message ?? receiptMessage ?? t('archive.notice.default_detail')}
                  </p>
                  {tasks.length ? (
                    <ul
                      className="pact-archive-result-tasks"
                      aria-label={t('archive.notice.stop_results_aria', { title: itemTitle })}
                    >
                      {tasks.map((task) => {
                        const outcome = result.receipt?.tasks.find(
                          (item) => item.sessionId === task.sessionId,
                        )?.outcome
                        return (
                          <li key={task.sessionId}>
                            <span className="text-caption">
                              {resolveDisplayTitle(task.title, task.titlePlaceholderKind, t)}
                            </span>
                            <span className="text-caption text-secondary">
                              {outcome === 'stopped'
                                ? t('archive.confirm.task_stopped')
                                : outcome === 'finished'
                                  ? t('archive.confirm.task_finished')
                                  : outcome === 'failed'
                                    ? t('archive.confirm.task_failed')
                                    : t('archive.confirm.task_unresolved')}
                            </span>
                          </li>
                        )
                      })}
                    </ul>
                  ) : null}
                  {result.sidebarRemoved && result.state === 'unresolved' ? (
                    <button
                      className="pact-archive-notice-button bg-surface-inverse text-caption font-medium text-inverse disabled:opacity-55"
                      type="button"
                      disabled={blocked}
                      onClick={() => onCheck(result)}
                    >
                      {t('archive.confirm.cta_check_status')}
                    </button>
                  ) : null}
                  {result.state === 'failed' ? (
                    <button
                      className="pact-archive-notice-button bg-surface-inverse text-caption font-medium text-inverse disabled:opacity-55"
                      type="button"
                      disabled={blocked}
                      onClick={() => onReview(result)}
                    >
                      {t('archive.confirm.cta_review_again')}
                    </button>
                  ) : null}
                </div>
                {result.actionError ? (
                  <p className="pact-archive-result-error text-caption text-danger" role="alert">
                    {result.actionError}
                  </p>
                ) : null}
              </li>
            )
          })}
        </ScrollArea>
        {pageCount > 1 ? (
          <div className="pact-archive-notice-footer">
            <div className="pact-archive-result-pages text-caption">
              <button
                className="pact-archive-notice-button hover:bg-surface-muted disabled:opacity-45"
                type="button"
                disabled={page === 0}
                onClick={() => setPageIndex(page - 1)}
              >
                {t('common.previous')}
              </button>
              <span>
                {t('archive.notice.page_range', {
                  start: page * ARCHIVE_RESULT_PAGE_SIZE + 1,
                  end: Math.min((page + 1) * ARCHIVE_RESULT_PAGE_SIZE, results.length),
                  total: results.length,
                })}
              </span>
              <button
                className="pact-archive-notice-button hover:bg-surface-muted disabled:opacity-45"
                type="button"
                disabled={page + 1 === pageCount}
                onClick={() => setPageIndex(page + 1)}
              >
                {t('common.next')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  )
}
