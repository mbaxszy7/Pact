import type * as monaco from 'monaco-editor/editor/editor.api.js'
import type { FocusEvent } from 'react'

import { ArrowUpRight, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  agentDisplayName,
  type SessionLineOriginBlock,
  type SessionLineOrigins,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { computeCodeLineNumbersMinChars } from './file-location'

const COMPACT_WIDTH_PX = 448 // 28rem
const POPOVER_WIDTH_PX = 304 // w-76 (19rem)
const POPOVER_ESTIMATED_HEIGHT_PX = 156
const POPOVER_EDGE_INSET_PX = 12
const POPOVER_LINE_OFFSET_PX = 26
const HOVER_OPEN_DELAY_MS = 140
export const HOVER_CLOSE_DELAY_MS = 250
// Matches monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS (pinned by unit test).
export const MONACO_GUTTER_LINE_NUMBERS_TARGET = 3

export interface ActiveOriginPopover {
  readonly block: SessionLineOriginBlock
  readonly anchorLine?: number | undefined
  readonly top: number
  readonly left?: number | undefined
  readonly pinned: boolean
}

export interface LineOriginPopoverInteractionProps {
  readonly onMouseEnter?: (() => void) | undefined
  readonly onMouseLeave?: (() => void) | undefined
  readonly onFocusCapture?: (() => void) | undefined
  readonly onBlurCapture?: ((event: FocusEvent<HTMLElement>) => void) | undefined
  readonly onCardUnmount?: (() => void) | undefined
}

interface ScopedOriginPopover {
  readonly scopeKey: string
  readonly popover: ActiveOriginPopover
}

function isSameOriginBlock(a: SessionLineOriginBlock, b: SessionLineOriginBlock): boolean {
  return a.startLine === b.startLine && a.endLine === b.endLine && a.sourceKey === b.sourceKey
}

export function findLineOriginBlock(
  blocks: readonly SessionLineOriginBlock[],
  lineNumber: number,
): SessionLineOriginBlock | undefined {
  let low = 0
  let high = blocks.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const block = blocks[mid]!
    if (lineNumber < block.startLine) {
      high = mid - 1
    } else if (lineNumber > block.endLine) {
      low = mid + 1
    } else {
      return block
    }
  }
  return undefined
}

const LINE_ORIGIN_LEFT_PAD_CHARS = 2

export function computeLineOriginMinChars(lineCount: number, compact: boolean): number {
  const digits = Math.max(4, String(Math.max(1, lineCount)).length)
  return LINE_ORIGIN_LEFT_PAD_CHARS + (compact ? 2 + digits : 5 + 1 + digits)
}

export function formatOriginGutterClock(
  iso: string,
  formatters: I18nRuntime['formatters'],
): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return '—'
  return formatters.formatTime(parsed, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

export function formatLineOriginGutterNumber(
  lineNumber: number,
  startBlock: SessionLineOriginBlock | undefined,
  compact: boolean,
  formatters: I18nRuntime['formatters'],
): string {
  if (!startBlock) return String(lineNumber)
  if (startBlock.origin.kind === 'recorded_step') {
    if (compact) return `· ${lineNumber}`
    return `${formatOriginGutterClock(startBlock.origin.timestampIso, formatters)} ${lineNumber}`
  }
  if (startBlock.origin.kind === 'external_or_unrecorded') {
    return `? ${lineNumber}`
  }
  return String(lineNumber)
}

function resolveOriginPrompt(
  origin: Extract<SessionLineOriginBlock['origin'], { kind: 'recorded_step' }>,
  t: I18nRuntime['t'],
): string {
  if (origin.promptSummary.length > 0) return origin.promptSummary
  if (origin.promptKind === 'image') return t('changes.range.prompt_image')
  if (origin.promptKind === 'terminal') return t('changes.range.prompt_terminal')
  if (origin.promptKind === 'conversation') return t('changes.range.prompt_conversation')
  return t('changes.range.prompt_empty')
}

export function useMonacoLineOrigins({
  editor,
  origins,
  active,
  scopeKey,
}: {
  editor: monaco.editor.ICodeEditor | undefined
  origins: SessionLineOrigins | undefined
  active: boolean
  scopeKey: string
}): {
  readonly popover: ActiveOriginPopover | undefined
  readonly closePopover: () => void
  readonly cardInteractionProps: LineOriginPopoverInteractionProps
} {
  const { formatters } = useI18n()
  const [popoverState, setPopoverState] = useState<ScopedOriginPopover | undefined>()
  const popoverStateRef = useRef<ScopedOriginPopover | undefined>(undefined)
  const scopeKeyRef = useRef(scopeKey)
  const hoverOpenTimerRef = useRef<number | undefined>(undefined)
  const hoverCloseTimerRef = useRef<number | undefined>(undefined)
  const cardHoveredRef = useRef(false)
  const cardFocusedRef = useRef(false)

  const commitPopoverState = useCallback(
    (
      updater: (current: ScopedOriginPopover | undefined) => ScopedOriginPopover | undefined,
    ): void => {
      const next = updater(popoverStateRef.current)
      if (next === popoverStateRef.current) return
      popoverStateRef.current = next
      setPopoverState(next)
    },
    [],
  )

  const clearHoverOpenTimer = useCallback((): void => {
    if (hoverOpenTimerRef.current !== undefined) {
      window.clearTimeout(hoverOpenTimerRef.current)
      hoverOpenTimerRef.current = undefined
    }
  }, [])

  const clearHoverCloseTimer = useCallback((): void => {
    if (hoverCloseTimerRef.current !== undefined) {
      window.clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = undefined
    }
  }, [])

  const closePopover = useCallback((): void => {
    clearHoverOpenTimer()
    clearHoverCloseTimer()
    cardHoveredRef.current = false
    cardFocusedRef.current = false
    commitPopoverState(() => undefined)
  }, [clearHoverCloseTimer, clearHoverOpenTimer, commitPopoverState])

  const dismissHoverImmediate = useCallback((): void => {
    clearHoverOpenTimer()
    clearHoverCloseTimer()
    commitPopoverState((current) => {
      if (!current || current.popover.pinned) return current
      cardHoveredRef.current = false
      cardFocusedRef.current = false
      return undefined
    })
  }, [clearHoverCloseTimer, clearHoverOpenTimer, commitPopoverState])

  const scheduleHoverClose = useCallback((): void => {
    clearHoverOpenTimer()
    const current = popoverStateRef.current
    if (!current || current.scopeKey !== scopeKeyRef.current || current.popover.pinned) {
      clearHoverCloseTimer()
      return
    }
    if (cardHoveredRef.current || cardFocusedRef.current) {
      clearHoverCloseTimer()
      return
    }
    if (hoverCloseTimerRef.current !== undefined) return
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = undefined
      if (cardHoveredRef.current || cardFocusedRef.current) return
      commitPopoverState((latest) => {
        if (!latest || latest.scopeKey !== scopeKeyRef.current || latest.popover.pinned) {
          return latest
        }
        return undefined
      })
    }, HOVER_CLOSE_DELAY_MS)
  }, [clearHoverCloseTimer, clearHoverOpenTimer, commitPopoverState])

  const startLineMap = useMemo(() => {
    const map = new Map<number, SessionLineOriginBlock>()
    if (!origins) return map
    for (const block of origins.blocks) {
      map.set(block.startLine, block)
    }
    return map
  }, [origins])

  useEffect(() => {
    scopeKeyRef.current = scopeKey
    if (
      !editor ||
      !active ||
      !origins ||
      origins.completeness === 'unavailable' ||
      origins.blocks.length === 0
    ) {
      clearHoverOpenTimer()
      clearHoverCloseTimer()
      cardHoveredRef.current = false
      cardFocusedRef.current = false
      commitPopoverState(() => undefined)
      return undefined
    }
    if (popoverStateRef.current && popoverStateRef.current.scopeKey !== scopeKey) {
      clearHoverOpenTimer()
      clearHoverCloseTimer()
      cardHoveredRef.current = false
      cardFocusedRef.current = false
      commitPopoverState(() => undefined)
    }

    const rawOptions = editor.getRawOptions()
    const previousLineNumbers = rawOptions.lineNumbers ?? 'on'
    const previousLineNumbersMinChars = rawOptions.lineNumbersMinChars ?? 4
    const previousSelectOnLineNumbers = rawOptions.selectOnLineNumbers ?? true

    const applyGutterOptions = (): void => {
      const width = editor.getLayoutInfo().width
      const compact = width > 0 && width < COMPACT_WIDTH_PX
      editor.updateOptions({
        lineNumbers: (lineNumber: number) =>
          formatLineOriginGutterNumber(
            lineNumber,
            startLineMap.get(lineNumber),
            compact,
            formatters,
          ),
        lineNumbersMinChars: computeLineOriginMinChars(origins.lineCount, compact),
        selectOnLineNumbers: false,
      })
    }

    applyGutterOptions()

    const resolveTop = (lineNumber: number): number => {
      const lineTop = editor.getTopForLineNumber(lineNumber) - editor.getScrollTop()
      const viewportHeight = editor.getLayoutInfo().height
      const maxTop = Math.max(POPOVER_EDGE_INSET_PX, viewportHeight - POPOVER_ESTIMATED_HEIGHT_PX)
      const belowTop = lineTop + POPOVER_LINE_OFFSET_PX
      const preferredTop =
        belowTop <= maxTop
          ? belowTop
          : Math.max(POPOVER_EDGE_INSET_PX, lineTop - POPOVER_ESTIMATED_HEIGHT_PX)
      return Math.max(POPOVER_EDGE_INSET_PX, Math.min(preferredTop, maxTop))
    }

    const resolveLeft = (): number => {
      const editorDom = editor.getDomNode?.()
      const container = editorDom?.closest<HTMLElement>('.relative') ?? editorDom?.parentElement
      if (!editorDom || !container) return POPOVER_EDGE_INSET_PX
      const editorRect = editorDom.getBoundingClientRect()
      const containerRect = container.getBoundingClientRect()
      const rawLeft = Math.max(
        POPOVER_EDGE_INSET_PX,
        Math.round(editorRect.left - containerRect.left) + POPOVER_EDGE_INSET_PX,
      )
      const maxLeft = Math.max(
        POPOVER_EDGE_INSET_PX,
        container.clientWidth - POPOVER_WIDTH_PX - POPOVER_EDGE_INSET_PX,
      )
      return Math.min(rawLeft, maxLeft)
    }

    const isGutterTarget = (type: number): boolean => type === MONACO_GUTTER_LINE_NUMBERS_TARGET

    const mouseDownDisposable = editor.onMouseDown((event) => {
      if (!isGutterTarget(event.target.type)) {
        dismissHoverImmediate()
        return
      }
      const lineNumber = event.target.position?.lineNumber
      const block = lineNumber ? findLineOriginBlock(origins.blocks, lineNumber) : undefined
      if (!lineNumber || !block) {
        dismissHoverImmediate()
        return
      }
      clearHoverOpenTimer()
      clearHoverCloseTimer()
      const existingSelection = editor.getSelection?.()
      if (existingSelection && !existingSelection.isEmpty()) {
        editor.setPosition?.({ lineNumber, column: 1 })
      }
      commitPopoverState(() => ({
        scopeKey,
        popover: {
          block,
          anchorLine: lineNumber,
          top: resolveTop(lineNumber),
          left: resolveLeft(),
          pinned: true,
        },
      }))
    })

    const mouseMoveDisposable = editor.onMouseMove((event) => {
      if (!isGutterTarget(event.target.type)) {
        scheduleHoverClose()
        return
      }
      const lineNumber = event.target.position?.lineNumber
      const block = lineNumber ? findLineOriginBlock(origins.blocks, lineNumber) : undefined
      if (!lineNumber || !block) {
        scheduleHoverClose()
        return
      }
      clearHoverCloseTimer()
      const current = popoverStateRef.current
      if (current?.scopeKey === scopeKey && current.popover.pinned) {
        clearHoverOpenTimer()
        return
      }
      if (
        current?.scopeKey === scopeKey &&
        !current.popover.pinned &&
        isSameOriginBlock(current.popover.block, block)
      ) {
        clearHoverOpenTimer()
        return
      }
      clearHoverOpenTimer()
      hoverOpenTimerRef.current = window.setTimeout(() => {
        hoverOpenTimerRef.current = undefined
        if (cardHoveredRef.current || cardFocusedRef.current) return
        commitPopoverState((latest) => {
          if (latest?.scopeKey === scopeKey && latest.popover.pinned) return latest
          return {
            scopeKey,
            popover: {
              block,
              anchorLine: lineNumber,
              top: resolveTop(lineNumber),
              left: resolveLeft(),
              pinned: false,
            },
          }
        })
      }, HOVER_OPEN_DELAY_MS)
    })

    const mouseLeaveDisposable = editor.onMouseLeave(() => {
      scheduleHoverClose()
    })

    const scrollDisposable = editor.onDidScrollChange(() => {
      dismissHoverImmediate()
    })

    const layoutDisposable = editor.onDidLayoutChange(() => {
      applyGutterOptions()
      commitPopoverState((current) => {
        if (!current || current.scopeKey !== scopeKey) return current
        const anchorLine = current.popover.anchorLine ?? current.popover.block.startLine
        const nextTop = resolveTop(anchorLine)
        const nextLeft = resolveLeft()
        if (current.popover.top === nextTop && current.popover.left === nextLeft) return current
        return {
          scopeKey: current.scopeKey,
          popover: { ...current.popover, top: nextTop, left: nextLeft },
        }
      })
    })

    return () => {
      clearHoverOpenTimer()
      clearHoverCloseTimer()
      mouseDownDisposable.dispose()
      mouseMoveDisposable.dispose()
      mouseLeaveDisposable.dispose()
      scrollDisposable.dispose()
      layoutDisposable.dispose()
      try {
        const currentModel = editor.getModel?.()
        const restoredLineNumbersMinChars = currentModel
          ? computeCodeLineNumbersMinChars(currentModel.getLineCount())
          : previousLineNumbersMinChars
        editor.updateOptions({
          lineNumbers: previousLineNumbers,
          lineNumbersMinChars: restoredLineNumbersMinChars,
          selectOnLineNumbers: previousSelectOnLineNumbers,
        })
      } catch {
        // Editor may already be disposed during rapid mode switches.
      }
    }
  }, [
    active,
    clearHoverCloseTimer,
    clearHoverOpenTimer,
    commitPopoverState,
    dismissHoverImmediate,
    editor,
    formatters,
    origins,
    scheduleHoverClose,
    scopeKey,
    startLineMap,
  ])

  const cardInteractionProps = useMemo<LineOriginPopoverInteractionProps>(
    () => ({
      onMouseEnter: () => {
        cardHoveredRef.current = true
        clearHoverOpenTimer()
        clearHoverCloseTimer()
      },
      onMouseLeave: () => {
        cardHoveredRef.current = false
        scheduleHoverClose()
      },
      onFocusCapture: () => {
        cardFocusedRef.current = true
        clearHoverOpenTimer()
        clearHoverCloseTimer()
      },
      onBlurCapture: (event) => {
        const nextTarget = event.relatedTarget
        if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return
        cardFocusedRef.current = false
        scheduleHoverClose()
      },
      onCardUnmount: () => {
        cardHoveredRef.current = false
        cardFocusedRef.current = false
        clearHoverCloseTimer()
      },
    }),
    [clearHoverCloseTimer, clearHoverOpenTimer, scheduleHoverClose],
  )

  const popover =
    editor &&
    active &&
    origins &&
    origins.completeness !== 'unavailable' &&
    origins.blocks.length > 0 &&
    popoverState?.scopeKey === scopeKey
      ? popoverState.popover
      : undefined

  return { popover, closePopover, cardInteractionProps }
}

export function LineOriginPopoverCard({
  popover,
  completeness,
  onClose,
  onJumpToMessage,
  interactionProps,
}: {
  popover: ActiveOriginPopover
  completeness: SessionLineOrigins['completeness']
  onClose: () => void
  onJumpToMessage?: ((userMessageId: string) => void) | undefined
  interactionProps?: LineOriginPopoverInteractionProps | undefined
}): React.JSX.Element {
  const { t, formatters } = useI18n()
  const { block } = popover
  const { origin } = block
  const spanLabel =
    block.startLine === block.endLine
      ? t('changes.origins.line_single', { line: block.startLine })
      : t('changes.origins.line_span', { start: block.startLine, end: block.endLine })
  const onCardUnmountRef = useRef(interactionProps?.onCardUnmount)

  useEffect(() => {
    onCardUnmountRef.current = interactionProps?.onCardUnmount
  }, [interactionProps?.onCardUnmount])

  useEffect(() => () => onCardUnmountRef.current?.(), [])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [onClose])

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Hover-bridge popover region tracks pointer/focus entry so inner controls remain reachable.
    <section
      aria-label={t('changes.origins.popover_aria')}
      data-pact-line-origin-popover
      onMouseEnter={interactionProps?.onMouseEnter}
      onMouseLeave={interactionProps?.onMouseLeave}
      onFocusCapture={interactionProps?.onFocusCapture}
      onBlurCapture={interactionProps?.onBlurCapture}
      style={{ top: `${popover.top}px`, left: `${popover.left ?? POPOVER_EDGE_INSET_PX}px` }}
      className="absolute z-20 w-76 max-w-[calc(100%-1.5rem)] rounded-xl border border-border bg-surface-raised p-3 text-caption shadow-popover"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {origin.kind === 'recorded_step' ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-tertiary">
              <span className="font-medium text-primary">
                {origin.roleDisplayName || agentDisplayName(origin.agentId)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {formatters.formatDateTime(origin.timestampIso)}
              </span>
            </div>
          ) : (
            <div className="font-medium text-primary">
              {origin.kind === 'external_or_unrecorded'
                ? t('changes.origins.external_title')
                : origin.kind === 'before_retained_window'
                  ? t('changes.origins.before_window_title')
                  : t('changes.origins.unknown_title')}
            </div>
          )}
        </div>
        <button
          type="button"
          aria-label={t('common.close')}
          onClick={onClose}
          className="pact-pressable -mt-0.5 -mr-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>

      <p className="mt-1.5 line-clamp-3 leading-relaxed text-secondary">
        {origin.kind === 'recorded_step'
          ? resolveOriginPrompt(origin, t)
          : origin.kind === 'external_or_unrecorded'
            ? t('changes.origins.external_desc')
            : origin.kind === 'before_retained_window'
              ? t('changes.origins.before_window_desc')
              : t('changes.origins.unknown_desc')}
      </p>

      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border/70 pt-2 text-[11px] text-tertiary">
        <span className="flex items-center gap-1.5 font-mono tabular-nums">
          <span>{spanLabel}</span>
          {completeness === 'partial' ? (
            <span className="rounded bg-surface-muted px-1.5 py-0.5 font-sans text-[10px] text-secondary">
              {t('changes.origins.partial_badge')}
            </span>
          ) : null}
        </span>
        {origin.kind === 'recorded_step' && onJumpToMessage ? (
          <button
            type="button"
            data-pact-line-origin-jump
            onClick={() => {
              onJumpToMessage(origin.userMessageId)
              onClose()
            }}
            className="pact-pressable inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span>{t('changes.origins.jump_to_message')}</span>
            <ArrowUpRight aria-hidden="true" className="size-3" strokeWidth={1.8} />
          </button>
        ) : null}
      </div>
    </section>
  )
}
