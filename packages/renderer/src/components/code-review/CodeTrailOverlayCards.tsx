import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Crosshair,
  MessageSquare,
  Plus,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { CodeTrail, CodeTrailStep } from '@pact/contracts'

import type { CodeTrailDisplayThread, CodeTrailReplyLiveStatus } from '../../app/useCodeTrail'

import { useI18n } from '../../i18n/LocaleProvider'
import { MessageMarkdown, type ProjectFileTarget } from '../conversation/MessageMarkdown'

const NOOP_OPEN_PROJECT_FILE = (_target: ProjectFileTarget): void => undefined

function effectiveReplyStatus(item: CodeTrailDisplayThread): CodeTrailReplyLiveStatus {
  if (item.replyStatus) return item.replyStatus
  return item.assistantReplyExcerpt?.trim() ? 'complete' : 'empty'
}

function effectiveReplyContent(item: CodeTrailDisplayThread): string | undefined {
  if (item.replyContent !== undefined) return item.replyContent
  return item.assistantReplyExcerpt
}

function isLiveReplyStatus(status: CodeTrailReplyLiveStatus): boolean {
  return status === 'thinking' || status === 'streaming'
}

function TrailCompactMarkdown({
  content,
  streaming = false,
  onOpenProjectFile,
}: {
  readonly content: string
  readonly streaming?: boolean | undefined
  readonly onOpenProjectFile?: ((target: ProjectFileTarget) => void) | undefined
}): React.JSX.Element {
  return (
    <div className="pact-trail-markdown">
      <MessageMarkdown
        content={content}
        streaming={streaming}
        onOpenProjectFile={onOpenProjectFile ?? NOOP_OPEN_PROJECT_FILE}
      />
    </div>
  )
}

export interface CodeTrailQaMemoryEntry {
  readonly expanded: boolean
  readonly seenLiveIds: ReadonlySet<string>
}

export function CodeTrailQaCollapsible({
  threads,
  hasOlder = false,
  standalone = false,
  memory,
  onMemoryChange,
  onLocateInChat,
  onOpenProjectFile,
  onHeightChange,
}: {
  readonly threads: readonly CodeTrailDisplayThread[]
  readonly hasOlder?: boolean | undefined
  readonly standalone?: boolean | undefined
  readonly memory?: CodeTrailQaMemoryEntry | undefined
  readonly onMemoryChange?: ((next: CodeTrailQaMemoryEntry) => void) | undefined
  readonly onLocateInChat?: ((messageId: string) => void) | undefined
  readonly onOpenProjectFile?: ((target: ProjectFileTarget) => void) | undefined
  readonly onHeightChange?: ((height: number) => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [localMemory, setLocalMemory] = useState<CodeTrailQaMemoryEntry>(() => {
    const initialLiveIds = threads
      .filter((item) => isLiveReplyStatus(effectiveReplyStatus(item)))
      .map((item) => item.commentId)
    return {
      expanded: initialLiveIds.length > 0,
      seenLiveIds: new Set(initialLiveIds),
    }
  })
  const currentMemory = memory ?? localMemory
  const expanded = currentMemory.expanded
  const seenLiveIds = currentMemory.seenLiveIds
  const commitMemory = (next: CodeTrailQaMemoryEntry): void => {
    if (onMemoryChange) onMemoryChange(next)
    else setLocalMemory(next)
  }

  const rootRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const onHeightChangeRef = useRef(onHeightChange)
  const onMemoryChangeRef = useRef(onMemoryChange)
  useEffect(() => {
    onHeightChangeRef.current = onHeightChange
    onMemoryChangeRef.current = onMemoryChange
  }, [onHeightChange, onMemoryChange])

  // Auto-expand once when a newly sent follow-up enters thinking/streaming, while preserving manual collapse.
  const unseenLiveIds = threads
    .filter(
      (item) => isLiveReplyStatus(effectiveReplyStatus(item)) && !seenLiveIds.has(item.commentId),
    )
    .map((item) => item.commentId)
  const unseenLiveIdsKey = unseenLiveIds.join(',')
  if (!onMemoryChange && unseenLiveIds.length > 0) {
    const nextSeen = new Set(seenLiveIds)
    for (const id of unseenLiveIds) nextSeen.add(id)
    setLocalMemory({ expanded: true, seenLiveIds: nextSeen })
  }
  useEffect(() => {
    if (!onMemoryChangeRef.current || !unseenLiveIdsKey) return
    const nextSeen = new Set(seenLiveIds)
    for (const id of unseenLiveIdsKey.split(',')) {
      if (id) nextSeen.add(id)
    }
    onMemoryChangeRef.current({ expanded: true, seenLiveIds: nextSeen })
  }, [seenLiveIds, unseenLiveIdsKey])

  const hasThreads = threads.length > 0
  const hasLiveThread = threads.some((item) => isLiveReplyStatus(effectiveReplyStatus(item)))
  const liveContentSignature = hasLiveThread
    ? threads
        .map(
          (item) =>
            `${item.commentId}:${effectiveReplyStatus(item)}:${effectiveReplyContent(item)?.length ?? 0}`,
        )
        .join('|')
    : ''

  useEffect(() => {
    if (!hasThreads) return undefined
    const el = rootRef.current
    if (!el) return undefined
    const report = () =>
      onHeightChangeRef.current?.(Math.ceil(el.getBoundingClientRect().height) + 12)
    report()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasThreads])

  // Keep the latest streaming output visible while the user remains at the bottom of the Q&A scroll container.
  useEffect(() => {
    if (!expanded || !hasLiveThread || !liveContentSignature || !stickToBottomRef.current) return
    const body = bodyRef.current
    if (!body) return
    body.scrollTop = body.scrollHeight
  }, [expanded, hasLiveThread, liveContentSignature])

  if (!hasThreads) return null
  const firstPreview = threads[0]!.questionBody

  return (
    <div
      ref={rootRef}
      data-pact-code-trail-qa-block
      className={
        standalone
          ? 'pointer-events-auto my-1.5 flex max-h-[480px] max-w-[660px] flex-col rounded-lg border border-border-strong bg-surface-raised shadow-xs'
          : 'mb-2.5 flex min-h-0 flex-col rounded-lg border border-border bg-surface-muted/70'
      }
    >
      <button
        type="button"
        data-pact-code-trail-qa-toggle
        aria-expanded={expanded}
        onClick={() => {
          const nextExpanded = !expanded
          if (nextExpanded) stickToBottomRef.current = true
          commitMemory({ expanded: nextExpanded, seenLiveIds })
        }}
        className="flex w-full shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
      >
        <MessageSquare
          aria-hidden="true"
          className="size-3.5 shrink-0 text-focus"
          strokeWidth={1.8}
        />
        <span className="shrink-0 font-medium text-focus">
          {t('code_trail.qa.count', { count: threads.length })}
        </span>
        {hasLiveThread ? (
          <output
            data-pact-code-trail-qa-live-dot
            aria-label={t('code_trail.qa.live_aria')}
            className="pact-code-trail-live-dot size-1.5 shrink-0 rounded-pill bg-focus"
          />
        ) : null}
        {!expanded ? (
          <span className="min-w-0 flex-1 truncate text-secondary">“{firstPreview}”</span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11.5px] font-medium text-tertiary">
          <span>{expanded ? t('code_trail.qa.collapse') : t('code_trail.qa.expand')}</span>
          {expanded ? (
            <ChevronUp aria-hidden="true" className="size-3" strokeWidth={1.85} />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3" strokeWidth={1.85} />
          )}
        </span>
      </button>

      {expanded ? (
        <div
          ref={bodyRef}
          data-pact-code-trail-qa-body
          onScroll={(event) => {
            const el = event.currentTarget
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
          }}
          className={`${standalone ? 'max-h-[420px]' : 'min-h-0 max-h-[220px] flex-1'} space-y-2.5 overflow-y-auto border-t border-border px-3 py-2.5 text-caption`}
        >
          {hasOlder ? (
            <p className="text-[11px] text-tertiary">{t('code_trail.qa.older_omitted')}</p>
          ) : null}
          {threads.map((item) => {
            const status = effectiveReplyStatus(item)
            const replyText = effectiveReplyContent(item)
            const borderTone =
              status === 'thinking' || status === 'streaming'
                ? 'border-focus/55'
                : status === 'incomplete'
                  ? 'border-status-warning-foreground/60'
                  : 'border-border-strong'

            return (
              <div key={item.commentId} className="space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <span className="mr-1.5 rounded bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium text-focus">
                      {t('code_trail.qa.question_label')}
                    </span>
                    <span className="break-words text-[12.5px] font-medium text-primary">
                      {item.questionBody}
                    </span>
                  </div>
                  {onLocateInChat ? (
                    <button
                      type="button"
                      data-pact-code-trail-locate-chat={item.sentWithMessageId}
                      onClick={() =>
                        onLocateInChat(item.assistantMessageId ?? item.sentWithMessageId)
                      }
                      className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-focus hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
                    >
                      <span>{t('code_trail.qa.locate_in_chat')}</span>
                      <ArrowUpRight aria-hidden="true" className="size-3" strokeWidth={1.85} />
                    </button>
                  ) : null}
                </div>

                <div
                  aria-label={t('code_trail.qa.answer_label')}
                  data-pact-code-trail-qa-status={status}
                  className={`border-l pl-2.5 transition-colors ${borderTone}`}
                >
                  {status === 'thinking' ? (
                    <output
                      data-pact-code-trail-qa-loading={item.commentId}
                      aria-live="polite"
                      aria-label={t('code_trail.qa.live_aria')}
                      className="inline-flex items-center gap-1 py-1.5"
                    >
                      {[0, 1, 2].map((dot) => (
                        <span
                          key={dot}
                          aria-hidden="true"
                          className="pact-code-trail-dot size-1.5 rounded-pill bg-focus"
                          style={{ animationDelay: `${dot * 160}ms` }}
                        />
                      ))}
                    </output>
                  ) : status === 'streaming' && replyText ? (
                    <div data-pact-code-trail-qa-streaming={item.commentId}>
                      <TrailCompactMarkdown
                        content={replyText}
                        streaming
                        onOpenProjectFile={onOpenProjectFile}
                      />
                      <output
                        aria-label={t('code_trail.qa.live_aria')}
                        className="pact-code-trail-live-dot mt-1 inline-block size-1.5 rounded-pill bg-focus"
                      />
                    </div>
                  ) : status === 'complete' && replyText ? (
                    <TrailCompactMarkdown
                      content={replyText}
                      onOpenProjectFile={onOpenProjectFile}
                    />
                  ) : status === 'stopped' ? (
                    <div className="space-y-1">
                      {replyText ? (
                        <TrailCompactMarkdown
                          content={replyText}
                          onOpenProjectFile={onOpenProjectFile}
                        />
                      ) : null}
                      <p className="text-[12px] text-tertiary">{t('code_trail.qa.stopped')}</p>
                    </div>
                  ) : status === 'incomplete' ? (
                    replyText ? (
                      <div className="space-y-1">
                        <TrailCompactMarkdown
                          content={replyText}
                          onOpenProjectFile={onOpenProjectFile}
                        />
                        <p className="text-[11.5px] text-status-warning-foreground">
                          {t('code_trail.qa.incomplete')}
                        </p>
                      </div>
                    ) : (
                      <div
                        data-pact-code-trail-qa-error={item.commentId}
                        className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px]"
                      >
                        <span className="text-status-warning-foreground">
                          {t('code_trail.qa.failed')}
                        </span>
                        {onLocateInChat ? (
                          <>
                            <span aria-hidden="true" className="text-tertiary">
                              ·
                            </span>
                            <button
                              type="button"
                              data-pact-code-trail-retry-in-chat={item.sentWithMessageId}
                              onClick={() => onLocateInChat(item.sentWithMessageId)}
                              className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                            >
                              <span>{t('code_trail.qa.retry_in_chat')}</span>
                              <ArrowUpRight
                                aria-hidden="true"
                                className="size-3"
                                strokeWidth={1.85}
                              />
                            </button>
                          </>
                        ) : null}
                      </div>
                    )
                  ) : (
                    <span className="italic text-tertiary">{t('code_trail.qa.no_reply')}</span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export function CodeTrailCalloutCard({
  trail,
  step,
  stepIndex,
  isStale,
  fileUnavailable = false,
  askDisabled = false,
  askDisabledReason,
  stepThreads,
  hasOlderThreads,
  qaMemory,
  onQaMemoryChange,
  onSelectStep,
  onPrevStep,
  onNextStep,
  onExitTrail,
  onAskHere,
  onLocateInChat,
  onOpenProjectFile,
  onHeightChange,
}: {
  readonly trail: CodeTrail
  readonly step: CodeTrailStep
  readonly stepIndex: number
  readonly isStale: boolean
  readonly fileUnavailable?: boolean | undefined
  readonly askDisabled?: boolean | undefined
  readonly askDisabledReason?: string | undefined
  readonly stepThreads: readonly CodeTrailDisplayThread[]
  readonly hasOlderThreads: boolean
  readonly qaMemory?: CodeTrailQaMemoryEntry | undefined
  readonly onQaMemoryChange?: ((next: CodeTrailQaMemoryEntry) => void) | undefined
  readonly onSelectStep: (index: number) => void
  readonly onPrevStep: () => void
  readonly onNextStep: () => void
  readonly onExitTrail: () => void
  readonly onAskHere: () => void
  readonly onLocateInChat?: ((messageId: string) => void) | undefined
  readonly onOpenProjectFile?: ((target: ProjectFileTarget) => void) | undefined
  readonly onHeightChange?: ((height: number) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const [menuOpen, setMenuOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const onHeightChangeRef = useRef(onHeightChange)
  const total = trail.steps.length
  const isFirst = stepIndex <= 0
  const isLast = stepIndex >= total - 1

  useEffect(() => {
    onHeightChangeRef.current = onHeightChange
  }, [onHeightChange])

  useEffect(() => {
    const el = cardRef.current
    if (!el) return undefined
    const report = () =>
      onHeightChangeRef.current?.(Math.ceil(el.getBoundingClientRect().height) + 16)
    report()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!menuOpen) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target
      if (cardRef.current && target instanceof Node && !cardRef.current.contains(target)) {
        setMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [menuOpen])

  return (
    <div
      ref={cardRef}
      data-pact-code-trail-callout={step.stepId}
      className="pact-code-trail-callout-enter pointer-events-auto my-2 flex max-h-[524px] max-w-[680px] flex-col rounded-xl border border-border-strong bg-surface-raised p-3 text-caption shadow-sheet"
    >
      <div className="relative mb-2 flex shrink-0 items-center justify-between gap-2 max-[699px]:items-start">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <button
            type="button"
            data-pact-code-trail-step-menu-btn
            aria-expanded={menuOpen}
            aria-label={t('code_trail.step_menu_aria')}
            onClick={() => setMenuOpen((open) => !open)}
            className="pact-pressable inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[11.5px] font-semibold text-focus transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-focus"
          >
            <Sparkles aria-hidden="true" className="size-3" strokeWidth={1.9} />
            <span>{t('code_trail.step_label', { current: stepIndex + 1, total })}</span>
            <ChevronDown aria-hidden="true" className="size-3" strokeWidth={1.9} />
          </button>
          <span className="text-[13px] font-semibold text-primary min-[700px]:truncate max-[699px]:basis-full max-[699px]:line-clamp-2">
            {step.title}
          </span>
          {fileUnavailable ? (
            <span
              data-pact-code-trail-unavailable-badge
              className="shrink-0 rounded-pill border border-status-warning-foreground/25 bg-status-warning-muted/60 px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground"
            >
              {t('code_trail.file_unavailable')}
            </span>
          ) : isStale ? (
            <span
              data-pact-code-trail-stale-badge
              className="shrink-0 rounded-pill border border-status-warning-foreground/25 bg-status-warning-muted/60 px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground"
            >
              {t('code_trail.file_updated')}
            </span>
          ) : null}
        </div>

        <button
          type="button"
          data-pact-code-trail-exit
          aria-label={t('code_trail.exit_aria')}
          title={t('code_trail.exit_aria')}
          onClick={onExitTrail}
          className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-tertiary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
        </button>

        {menuOpen ? (
          <div
            data-pact-code-trail-step-menu
            role="menu"
            className="absolute left-0 top-7 z-40 max-h-64 w-[340px] max-w-full overflow-y-auto rounded-xl border border-border-strong bg-surface-raised p-1 shadow-popover"
          >
            {trail.steps.map((candidate, idx) => (
              <button
                key={candidate.stepId}
                type="button"
                role="menuitem"
                data-pact-code-trail-menu-item={idx}
                onClick={() => {
                  setMenuOpen(false)
                  onSelectStep(idx)
                }}
                className={`flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption transition-colors hover:bg-row-hover ${
                  idx === stepIndex
                    ? 'bg-row-selected font-semibold text-primary'
                    : 'text-secondary'
                }`}
              >
                <span
                  className={`grid size-4 shrink-0 place-items-center rounded-pill font-mono text-[10px] ${
                    idx === stepIndex ? 'bg-focus text-white' : 'bg-surface-muted text-secondary'
                  }`}
                >
                  {idx + 1}
                </span>
                <span className="min-w-0 flex-1 truncate">{candidate.title}</span>
                <span className="shrink-0 font-mono text-[11px] text-tertiary">
                  {candidate.filePath.split('/').pop()}:{candidate.startLine}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="mb-2.5 max-h-[140px] shrink-0 overflow-y-auto">
        <TrailCompactMarkdown content={step.body} onOpenProjectFile={onOpenProjectFile} />
      </div>

      <CodeTrailQaCollapsible
        threads={stepThreads}
        hasOlder={hasOlderThreads}
        memory={qaMemory}
        onMemoryChange={onQaMemoryChange}
        onLocateInChat={onLocateInChat}
        onOpenProjectFile={onOpenProjectFile}
      />

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border pt-2">
        <button
          type="button"
          data-pact-code-trail-ask
          disabled={askDisabled}
          title={askDisabled ? askDisabledReason : undefined}
          onClick={onAskHere}
          className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-border-strong bg-surface px-2.5 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-surface disabled:hover:text-secondary"
        >
          <Plus aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
          <span>{t('code_trail.ask')}</span>
        </button>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-pact-code-trail-prev
            disabled={isFirst}
            aria-label={t('code_trail.prev')}
            title={t('code_trail.prev')}
            onClick={onPrevStep}
            className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg border border-border bg-surface text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
          >
            <ArrowLeft aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
          </button>

          <button
            type="button"
            data-pact-code-trail-next
            onClick={isLast ? onExitTrail : onNextStep}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-surface-inverse px-2.5 text-caption font-semibold text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span>{isLast ? t('code_trail.finish') : t('code_trail.next')}</span>
            {!isLast ? (
              <ArrowRight aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
            ) : null}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Distilled 3-element floating return pill shown ONLY when off-step or scrolled away. */
export function CodeTrailFloatingReturnPill({
  stepIndex,
  totalSteps,
  stepTitle,
  onReturnToStep,
  onNextStep,
  onExitTrail,
}: {
  readonly stepIndex: number
  readonly totalSteps: number
  readonly stepTitle: string
  readonly onReturnToStep: () => void
  readonly onNextStep: () => void
  readonly onExitTrail: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const isLast = stepIndex >= totalSteps - 1
  return (
    <div
      data-pact-code-trail-return-pill
      className="pointer-events-auto absolute bottom-4 left-1/2 z-30 flex h-8 max-w-[92%] -translate-x-1/2 items-center gap-1 rounded-pill border border-focus/35 bg-surface-raised/95 px-1.5 text-caption shadow-popover backdrop-blur-md"
    >
      <button
        type="button"
        data-pact-code-trail-return-btn
        onClick={onReturnToStep}
        className="pact-pressable inline-flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-pill px-2 font-medium text-focus transition-colors hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-focus"
      >
        <Crosshair aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.9} />
        <span className="truncate">
          {t('code_trail.return_pill', {
            current: stepIndex + 1,
            total: totalSteps,
            title: stepTitle,
          })}
        </span>
      </button>

      <button
        type="button"
        data-pact-code-trail-pill-next
        aria-label={isLast ? t('code_trail.finish') : t('code_trail.next')}
        title={isLast ? t('code_trail.finish') : t('code_trail.next')}
        onClick={isLast ? onExitTrail : onNextStep}
        className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-pill bg-surface-inverse text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus"
      >
        <ArrowRight aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
      </button>

      <button
        type="button"
        data-pact-code-trail-pill-exit
        aria-label={t('code_trail.exit_aria')}
        title={t('code_trail.exit_aria')}
        onClick={onExitTrail}
        className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-pill text-tertiary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
      >
        <X aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
      </button>
    </div>
  )
}

/**
 * Centered fallback rendered when a Code Trail step points to a deleted, renamed,
 * or unpreviewable file so the user can still read its explanation, inspect historical Q&A,
 * and navigate cleanly to the next or previous step without hitting a dead end.
 */
export function CodeTrailMissingFileStage({
  trail,
  step,
  stepIndex,
  stepThreads,
  hasOlderThreads,
  message,
  isError = true,
  retryDisabled = false,
  onRetry,
  onSelectStep,
  onPrevStep,
  onNextStep,
  onExitTrail,
  onAskHere,
  onLocateInChat,
  onOpenProjectFile,
}: {
  readonly trail: CodeTrail
  readonly step: CodeTrailStep
  readonly stepIndex: number
  readonly stepThreads: readonly CodeTrailDisplayThread[]
  readonly hasOlderThreads: boolean
  readonly message: string
  readonly isError?: boolean | undefined
  readonly retryDisabled?: boolean | undefined
  readonly onRetry?: (() => void) | undefined
  readonly onSelectStep: (index: number) => void
  readonly onPrevStep: () => void
  readonly onNextStep: () => void
  readonly onExitTrail: () => void
  readonly onAskHere: () => void
  readonly onLocateInChat?: ((messageId: string) => void) | undefined
  readonly onOpenProjectFile?: ((target: ProjectFileTarget) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      data-pact-code-trail-missing-file-stage={step.stepId}
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-y-auto p-6"
    >
      <div className="w-full max-w-[680px]">
        <CodeTrailCalloutCard
          key={step.stepId}
          trail={trail}
          step={step}
          stepIndex={stepIndex}
          isStale={false}
          fileUnavailable
          askDisabled
          askDisabledReason={t('code_trail.ask_disabled_file_unavailable')}
          stepThreads={stepThreads}
          hasOlderThreads={hasOlderThreads}
          onSelectStep={onSelectStep}
          onPrevStep={onPrevStep}
          onNextStep={onNextStep}
          onExitTrail={onExitTrail}
          onAskHere={onAskHere}
          onLocateInChat={onLocateInChat}
          onOpenProjectFile={onOpenProjectFile}
        />
      </div>

      <div
        role={isError ? 'alert' : 'status'}
        className="flex w-full max-w-[680px] flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-muted/70 px-3.5 py-2.5 text-caption"
      >
        <div
          className={`flex min-w-0 flex-1 items-center gap-2 ${
            isError ? 'text-status-danger-foreground' : 'text-secondary'
          }`}
        >
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 break-words">{message}</span>
        </div>
        {onRetry ? (
          <button
            type="button"
            disabled={retryDisabled}
            data-pact-cr-file-retry
            className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-row-hover disabled:cursor-not-allowed disabled:opacity-45"
            onClick={onRetry}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            <span>{t('common.retry')}</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}
