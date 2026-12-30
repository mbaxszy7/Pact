import type { RefObject } from 'react'

import { AlertTriangle, ArrowLeft, PanelLeft, Search, Send, X } from 'lucide-react'

import { useI18n } from '../../i18n/LocaleProvider'

export interface CodeReviewWorkbenchHeaderProps {
  readonly explorerToggleRef: RefObject<HTMLButtonElement | null>
  readonly explorerOpen: boolean
  readonly isMobileViewport: boolean
  readonly isExploreChrome: boolean
  readonly projectName: string
  readonly sessionTitle: string
  readonly reviewedCount: number
  readonly totalChangedFiles: number
  readonly quickOpenShortcut: string
  readonly scopeSwitcherElement: React.ReactNode
  readonly feedbackOpen: boolean
  readonly feedbackBlocked: boolean
  readonly offlineBlocked: boolean
  readonly nativeInputBlocked: boolean
  readonly totalDraftCount: number
  readonly fileDraftCount: number
  readonly chatDraftCount: number
  readonly feedbackNote: string
  readonly canSendFeedback: boolean
  readonly sendingFeedback: boolean
  readonly onToggleExplorer: () => void
  readonly onCloseWorkbench: () => void
  readonly onOpenQuickOpen: () => void
  readonly onToggleFeedbackOpen: () => void
  readonly onCloseFeedback: () => void
  readonly onFeedbackNoteChange: (value: string) => void
  readonly onSendFeedback: () => void
}

export function CodeReviewWorkbenchHeader({
  explorerToggleRef,
  explorerOpen,
  isMobileViewport,
  isExploreChrome,
  projectName,
  sessionTitle,
  reviewedCount,
  totalChangedFiles,
  quickOpenShortcut,
  scopeSwitcherElement,
  feedbackOpen,
  feedbackBlocked,
  offlineBlocked,
  nativeInputBlocked,
  totalDraftCount,
  fileDraftCount,
  chatDraftCount,
  feedbackNote,
  canSendFeedback,
  sendingFeedback,
  onToggleExplorer,
  onCloseWorkbench,
  onOpenQuickOpen,
  onToggleFeedbackOpen,
  onCloseFeedback,
  onFeedbackNoteChange,
  onSendFeedback,
}: CodeReviewWorkbenchHeaderProps): React.JSX.Element {
  const { t } = useI18n()

  return (
    <header className="pact-titlebar workspace-titlebar h-12 shrink-0 bg-canvas">
      <div
        data-pact-cr-titlebar-content
        className="pact-titlebar-content flex h-full min-w-0 items-center justify-between gap-2 px-3 lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] lg:gap-3 lg:px-3.5"
      >
        {/* Left: borderless explorer toggle + quiet Back to Chat + subtle project context */}
        <div className="flex min-w-0 items-center gap-1">
          <button
            ref={explorerToggleRef}
            type="button"
            data-pact-cr-explorer-toggle
            aria-expanded={explorerOpen}
            aria-label={t('code_review.header.toggle_explorer')}
            title={t('code_review.header.toggle_explorer')}
            className={`pact-pressable relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
              explorerOpen
                ? 'bg-row-selected text-primary'
                : 'text-secondary hover:bg-row-hover hover:text-primary'
            }`}
            onClick={onToggleExplorer}
          >
            <PanelLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {isMobileViewport && !isExploreChrome && totalChangedFiles > 0 ? (
              <span
                aria-hidden="true"
                data-pact-cr-explorer-badge
                className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-surface-inverse px-1 text-[10px] leading-none font-semibold tabular-nums text-inverse"
              >
                {totalChangedFiles > 99 ? '99+' : totalChangedFiles}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            data-pact-cr-back-to-chat
            className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            onClick={onCloseWorkbench}
          >
            <ArrowLeft aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span>{t('code_review.header.back_to_chat')}</span>
          </button>

          <div
            className="hidden min-w-0 items-center gap-1.5 text-caption lg:flex"
            title={`${projectName} / ${sessionTitle}`}
          >
            <span aria-hidden="true" className="shrink-0 text-border-strong">
              /
            </span>
            <span className="max-w-40 truncate text-tertiary">{projectName}</span>
          </div>
        </div>

        {/* Center: single primary scope switcher (relocated into Explorer drawer on < 700px mobile) */}
        {!isExploreChrome && !isMobileViewport ? (
          scopeSwitcherElement
        ) : (
          <div aria-hidden="true" className="hidden lg:block" />
        )}

        {/* Right: review progress -> Quick Open -> Send feedback */}
        <div className="flex min-w-0 shrink-0 items-center justify-end gap-1.5">
          {!isExploreChrome ? (
            <div
              data-pact-cr-files-progress
              title={t('code_review.header.files_reviewed', {
                reviewed: reviewedCount,
                total: totalChangedFiles,
              })}
              className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap px-1.5 text-[11.5px] font-medium tabular-nums text-secondary lg:inline-flex"
            >
              <span
                aria-hidden="true"
                className="inline-block h-1 w-7 overflow-hidden rounded-full bg-border-strong"
              >
                <span
                  className={`block h-full rounded-full transition-all duration-200 ${
                    totalChangedFiles > 0 && reviewedCount >= totalChangedFiles
                      ? 'bg-diff-added-foreground'
                      : 'bg-focus'
                  }`}
                  style={{
                    width: `${
                      totalChangedFiles > 0
                        ? Math.min(100, Math.round((reviewedCount / totalChangedFiles) * 100))
                        : 0
                    }%`,
                  }}
                />
              </span>
              <span>
                {reviewedCount} / {totalChangedFiles}
              </span>
            </div>
          ) : null}

          <button
            type="button"
            aria-label={t('code_review.header.quick_open')}
            title={t('code_review.header.quick_open')}
            data-pact-cr-quick-open-btn
            className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-caption text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            onClick={onOpenQuickOpen}
          >
            <Search aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
            <kbd className="hidden rounded bg-surface-muted px-1 py-0.5 font-mono text-[10px] text-tertiary lg:inline">
              {quickOpenShortcut}
            </kbd>
          </button>

          {/* Decoupled Send feedback trigger & popover */}
          <div className="relative shrink-0" data-titlebar-interactive>
            <button
              type="button"
              data-pact-cr-send-feedback-btn
              className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-surface-inverse px-3 text-caption font-medium text-inverse hover:brightness-95 focus-visible:outline-2 focus-visible:outline-focus"
              onClick={onToggleFeedbackOpen}
            >
              <Send aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              <span>
                {totalDraftCount > 0
                  ? t('code_review.header.send_feedback_count', { count: totalDraftCount })
                  : t('code_review.header.send_feedback')}
              </span>
            </button>

            {feedbackOpen ? (
              <dialog
                open
                aria-label={t('code_review.feedback.title')}
                data-pact-cr-feedback-popover
                className="select-text absolute top-10 right-0 left-auto z-40 m-0 w-[min(22rem,calc(100vw-1.5rem))] rounded-2xl border border-border-strong bg-surface-raised p-3.5 text-caption text-primary shadow-popover"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="font-semibold text-primary">
                    {t('code_review.feedback.title')}
                  </span>
                  <button
                    type="button"
                    aria-label={t('common.close')}
                    className="grid size-5 cursor-pointer place-items-center rounded text-tertiary hover:bg-row-hover hover:text-primary"
                    onClick={onCloseFeedback}
                  >
                    <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  </button>
                </div>

                {feedbackBlocked ? (
                  <div className="mb-3 rounded-xl border border-status-warning/40 bg-status-warning-muted p-2.5 text-status-warning-foreground">
                    <div className="flex items-start gap-2">
                      <AlertTriangle
                        aria-hidden="true"
                        className="mt-0.5 size-4 shrink-0"
                        strokeWidth={1.75}
                      />
                      <p className="leading-relaxed">
                        {offlineBlocked
                          ? t('code_review.feedback.blocked_disconnected')
                          : nativeInputBlocked
                            ? t('code_review.feedback.blocked_native_input')
                            : t('code_review.feedback.blocked_recovery')}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="mt-2 inline-flex h-7 cursor-pointer items-center rounded-lg bg-surface-raised px-2.5 font-medium text-primary hover:bg-row-hover"
                      onClick={() => {
                        onCloseFeedback()
                        onCloseWorkbench()
                      }}
                    >
                      {t('code_review.feedback.go_to_chat')}
                    </button>
                  </div>
                ) : null}

                <p data-pact-cr-feedback-summary className="mb-2 text-secondary">
                  {totalDraftCount === 0
                    ? t('code_review.feedback.no_comments')
                    : chatDraftCount > 0
                      ? t('code_review.feedback.mixed_summary', {
                          fileCount: fileDraftCount,
                          chatCount: chatDraftCount,
                        })
                      : t('code_review.feedback.file_only_summary', { count: fileDraftCount })}
                </p>

                <label className="mb-1 block text-[11px] font-medium text-secondary">
                  {t('code_review.feedback.note_label')}
                </label>
                <textarea
                  rows={3}
                  maxLength={4000}
                  value={feedbackNote}
                  placeholder={t('code_review.feedback.note_placeholder')}
                  data-pact-cr-feedback-note
                  className="w-full resize-none rounded-xl border border-border bg-surface px-2.5 py-2 text-[12.5px] text-primary outline-none focus:border-focus"
                  onChange={(event) => onFeedbackNoteChange(event.target.value)}
                />
                <p className="mt-1.5 text-[11px] text-tertiary">
                  {t('code_review.feedback.composer_preserved')}
                </p>
                <div className="mt-3 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    className="pact-pressable h-7.5 cursor-pointer rounded-lg border border-border bg-surface px-2.5 font-medium text-secondary hover:bg-row-hover hover:text-primary"
                    onClick={onCloseFeedback}
                  >
                    {t('code_review.comment.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={!canSendFeedback}
                    data-pact-cr-feedback-submit
                    className="pact-pressable inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-inverse px-3 font-medium text-inverse disabled:cursor-default disabled:opacity-45"
                    onClick={onSendFeedback}
                  >
                    <Send aria-hidden="true" className="size-3" strokeWidth={1.75} />
                    <span>
                      {sendingFeedback
                        ? t('code_review.feedback.sending')
                        : t('code_review.feedback.send')}
                    </span>
                  </button>
                </div>
              </dialog>
            ) : null}
          </div>
        </div>
      </div>
    </header>
  )
}
