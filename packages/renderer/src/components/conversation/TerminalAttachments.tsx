import { ChevronDown, ChevronRight, LoaderCircle, SquareTerminal, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { TerminalAttachmentSnapshot, TerminalSummary } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import type { ComposerTerminalAttachmentDraft } from './conversation-draft-helpers'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

const textEncoder = new TextEncoder()

export function formatTerminalBytesLabel(text: string): string {
  const bytes = textEncoder.encode(text).byteLength
  if (bytes < 1024) return `${bytes} B`
  const kib = bytes / 1024
  return `${kib >= 10 ? Math.round(kib) : kib.toFixed(1)} KiB`
}

export function resolveTerminalDisplayTitle(
  terminal: Pick<TerminalSummary, 'title' | 'defaultTitleIndex'>,
  t: I18nRuntime['t'],
): string {
  return terminal.defaultTitleIndex
    ? t('placeholder.terminal', { index: String(terminal.defaultTitleIndex) })
    : terminal.title
}

export function resolveTerminalCommandLabel(
  terminal: Pick<TerminalSummary, 'foregroundCommand' | 'lastCommand'>,
): string | undefined {
  const fg = terminal.foregroundCommand?.trim()
  const last = terminal.lastCommand?.trim()
  if (last && fg && last !== fg && last.includes(' ')) return last
  return fg || last || undefined
}

export function resolveTerminalFallbackLocation(
  terminal: Pick<TerminalSummary, 'cwd' | 'shell'>,
): string | undefined {
  const cwdTrimmed = terminal.cwd.replace(/[\\/]+$/u, '')
  const dirName = cwdTrimmed.split(/[\\/]/u).findLast(Boolean)
  const shellRaw = terminal.shell.replace(/[\\/]+$/u, '')
  const shellName = shellRaw
    .split(/[\\/]/u)
    .findLast(Boolean)
    ?.replace(/\.exe$/iu, '')
  if (dirName && shellName) return `${dirName} · ${shellName}`
  return dirName || shellName || undefined
}

export function resolveTerminalMentionSubtitle(
  terminal: Pick<TerminalSummary, 'foregroundCommand' | 'lastCommand' | 'cwd' | 'shell'>,
): string | undefined {
  return resolveTerminalCommandLabel(terminal) ?? resolveTerminalFallbackLocation(terminal)
}

export function filterProjectTerminalsForMention(
  terminals: readonly TerminalSummary[],
  rawQuery: string,
  t: I18nRuntime['t'],
): TerminalSummary[] {
  if (!terminals.length) return []
  const query = rawQuery.trim().toLowerCase()
  if (!query) return [...terminals]
  const genericKeywords = ['terminal', 'terminals', 'term', '终端']
  const matchesGeneric =
    query === '终' || (query.length >= 2 && genericKeywords.some((kw) => kw.startsWith(query)))
  return terminals.filter((terminal) => {
    if (matchesGeneric) return true
    const localizedTitle = resolveTerminalDisplayTitle(terminal, t).toLowerCase()
    const indexStr = String(terminal.index)
    const command = (terminal.foregroundCommand ?? '').toLowerCase()
    const lastCommand = (terminal.lastCommand ?? '').toLowerCase()
    const subtitle = (resolveTerminalMentionSubtitle(terminal) ?? '').toLowerCase()
    const branch = (terminal.worktreeBranch ?? '').toLowerCase()
    const rawTitle = terminal.title.toLowerCase()
    return (
      localizedTitle.includes(query) ||
      rawTitle.includes(query) ||
      indexStr === query ||
      `t${indexStr}` === query ||
      command.includes(query) ||
      lastCommand.includes(query) ||
      subtitle.includes(query) ||
      branch.includes(query)
    )
  })
}

export function TerminalStatusBadge({
  state,
  exitCode,
  hasActiveChild,
  closedSnapshot = false,
  compact = false,
}: {
  state?: TerminalSummary['state'] | undefined
  exitCode?: number | null | undefined
  hasActiveChild?: boolean | undefined
  closedSnapshot?: boolean | undefined
  compact?: boolean | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const baseClass = compact
    ? 'inline-flex h-4 shrink-0 items-center rounded-[5px] px-1.5 font-mono text-[10px] font-semibold leading-none tabular-nums'
    : 'inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 font-mono text-[10.5px] font-semibold leading-none tabular-nums'

  if (closedSnapshot) {
    return (
      <span className={`${baseClass} border border-border bg-surface-muted text-tertiary`}>
        {t('conversation.terminal.closed_snapshot')}
      </span>
    )
  }
  if (state === 'error' || (exitCode !== null && exitCode !== undefined && exitCode !== 0)) {
    return (
      <span className={`${baseClass} bg-status-danger-muted text-status-danger-foreground`}>
        {exitCode !== null && exitCode !== undefined ? `✕ ${exitCode}` : '✕'}
      </span>
    )
  }
  if (state === 'starting' || (state === 'running' && hasActiveChild)) {
    return (
      <span className={`${baseClass} bg-status-info-muted text-status-info-foreground`}>
        {t('conversation.terminal.running')}
      </span>
    )
  }
  if (exitCode === 0) {
    return (
      <span className={`${baseClass} bg-status-ready-muted text-status-ready-foreground`}>✓ 0</span>
    )
  }
  if (state === 'running') {
    return (
      <span className={`${baseClass} border border-border bg-surface-muted text-tertiary`}>
        {t('conversation.terminal.idle')}
      </span>
    )
  }
  return (
    <span className={`${baseClass} border border-border bg-surface-muted text-tertiary`}>
      {t('conversation.terminal.idle')}
    </span>
  )
}

function restoreChipTriggerFocus(container: HTMLElement | null, terminalId: string): void {
  window.requestAnimationFrame(() => {
    const chip = Array.from(
      container?.querySelectorAll<HTMLElement>('[data-pact-terminal-chip]') ?? [],
    ).find((el) => el.dataset.pactTerminalChip === terminalId)
    const trigger = chip?.querySelector<HTMLButtonElement>('button')
    if (trigger?.isConnected) trigger.focus({ preventScroll: true })
  })
}

export function ComposerTerminalChips({
  attachments,
  projectTerminals,
  disabled,
  embedded = false,
  onRemove,
  onFocusTerminal,
}: {
  attachments: readonly ComposerTerminalAttachmentDraft[]
  projectTerminals: readonly TerminalSummary[]
  disabled: boolean
  embedded?: boolean | undefined
  onRemove: (terminalId: string) => void
  onFocusTerminal?: ((terminalId: string) => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [previewTerminalId, setPreviewTerminalId] = useState<string | undefined>()
  const containerRef = useRef<HTMLDivElement>(null)

  const activePreviewId = attachments.some((item) => item.terminalId === previewTerminalId)
    ? previewTerminalId
    : undefined

  useEffect(() => {
    if (!activePreviewId) return undefined
    const handlePointerDown = (event: PointerEvent): void => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setPreviewTerminalId(undefined)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // Yield Escape to any open modal dialog, active autocomplete listbox, or open popover menu.
      if (
        document.querySelector(
          'dialog[open], [role="listbox"]:not([inert]):not([aria-hidden="true"]):not([hidden]), [aria-haspopup="menu"][aria-expanded="true"]',
        )
      ) {
        return
      }
      const focusInside = Boolean(
        document.activeElement && containerRef.current?.contains(document.activeElement),
      )
      event.preventDefault()
      event.stopPropagation()
      setPreviewTerminalId(undefined)
      if (focusInside) {
        restoreChipTriggerFocus(containerRef.current, activePreviewId)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [activePreviewId])

  if (!attachments.length) return null

  const liveById = new Map(projectTerminals.map((item) => [item.id, item]))
  const previewItem = activePreviewId
    ? attachments.find((item) => item.terminalId === activePreviewId)
    : undefined
  const previewLive = previewItem ? liveById.get(previewItem.terminalId) : undefined
  const previewClosed = Boolean(previewItem && !previewLive)
  const previewTitle = previewItem
    ? previewLive
      ? resolveTerminalDisplayTitle(previewLive, t)
      : resolveTerminalDisplayTitle(previewItem, t)
    : ''

  return (
    <div ref={containerRef} className={embedded ? 'relative contents' : 'relative w-full'}>
      {previewItem ? (
        <section
          aria-label={t('conversation.terminal.preview_aria', { title: previewTitle })}
          data-pact-terminal-preview
          className="absolute bottom-[calc(100%+0.5rem)] left-2 z-40 w-[min(34rem,calc(100%-1rem))] overflow-hidden rounded-xl border border-border-strong bg-menu-surface text-primary shadow-popover"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-caption">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-primary">
              <SquareTerminal
                aria-hidden="true"
                className="size-3.5 shrink-0 text-focus"
                strokeWidth={1.85}
              />
              <span className="truncate">
                {t('conversation.terminal.preview_title', { title: previewTitle })}
              </span>
              {previewItem.capturedTruncated ? (
                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-border bg-surface-muted px-1.5 font-mono text-[10px] font-semibold text-tertiary">
                  {t('conversation.terminal.truncated_tail')}
                </span>
              ) : null}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {!previewClosed && onFocusTerminal ? (
                <button
                  type="button"
                  className="cursor-pointer text-caption font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  onClick={() => {
                    setPreviewTerminalId(undefined)
                    onFocusTerminal(previewItem.terminalId)
                  }}
                >
                  {t('conversation.terminal.focus_terminal')}
                </button>
              ) : null}
              <button
                type="button"
                aria-label={t('common.close')}
                className="grid size-5 cursor-pointer place-items-center rounded text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                onClick={() => {
                  const closingId = previewItem.terminalId
                  setPreviewTerminalId(undefined)
                  restoreChipTriggerFocus(containerRef.current, closingId)
                }}
              >
                <X aria-hidden="true" className="size-3.5" strokeWidth={2} />
              </button>
            </span>
          </div>
          <ScrollArea
            axis="y"
            inset="compact"
            className="max-h-40 bg-code-block px-3 py-2.5"
            viewportClassName="font-mono text-[11.5px] leading-relaxed text-code-foreground"
          >
            {previewItem.tailStatus === 'loading' && previewItem.capturedText === undefined ? (
              <span className="inline-flex items-center gap-1.5 text-tertiary">
                <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                {t('conversation.terminal.preview_loading')}
              </span>
            ) : previewItem.tailStatus === 'unavailable' &&
              previewItem.capturedText === undefined ? (
              <span className="text-tertiary">
                {t('conversation.terminal.preview_unavailable')}
              </span>
            ) : previewItem.capturedText ? (
              <pre className="m-0 whitespace-pre-wrap break-words font-mono">
                {previewItem.capturedText}
              </pre>
            ) : (
              <span className="text-tertiary">{t('conversation.terminal.preview_empty')}</span>
            )}
          </ScrollArea>
        </section>
      ) : null}

      <div
        className={embedded ? 'contents' : 'flex w-full flex-wrap items-center gap-1.5 px-2 pt-1'}
        aria-label={t('conversation.terminal.chips_aria')}
        data-pact-terminal-chips
      >
        {attachments.map((item) => {
          const live = liveById.get(item.terminalId)
          const closedSnapshot = !live
          const epochChanged = Boolean(
            live && item.inputEpoch !== undefined && live.inputEpoch !== item.inputEpoch,
          )
          const useLiveMeta = Boolean(live && !epochChanged)
          const title = live
            ? resolveTerminalDisplayTitle(live, t)
            : resolveTerminalDisplayTitle(item, t)
          const liveCommand = live ? resolveTerminalCommandLabel(live) : undefined
          const command = useLiveMeta
            ? (liveCommand ?? item.command)
            : (item.command ?? liveCommand)
          const state = useLiveMeta ? live!.state : item.state
          const exitCode = useLiveMeta ? (live!.exitCode ?? item.exitCode) : item.exitCode
          const hasActiveChild = useLiveMeta ? live!.hasActiveChild : false
          const isErr =
            !closedSnapshot &&
            (state === 'error' || (exitCode !== null && exitCode !== undefined && exitCode !== 0))
          const isPreviewActive = activePreviewId === item.terminalId

          return (
            <div
              key={item.terminalId}
              data-pact-terminal-chip={item.terminalId}
              data-closed-snapshot={closedSnapshot ? 'true' : 'false'}
              className={`inline-flex h-[26px] max-w-full items-center gap-1 rounded-lg border pl-2 pr-1 text-caption transition-colors ${
                isPreviewActive
                  ? 'border-focus bg-surface-muted ring-2 ring-focus/20'
                  : isErr
                    ? 'border-status-danger/35 bg-status-danger-muted text-primary'
                    : 'border-border-strong bg-surface-muted text-primary'
              }`}
            >
              <button
                type="button"
                className="inline-flex h-full min-w-0 cursor-pointer items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-focus"
                aria-expanded={isPreviewActive}
                aria-label={t('conversation.terminal.preview_aria', { title })}
                title={t('conversation.terminal.preview_title', { title })}
                onClick={() =>
                  setPreviewTerminalId((curr) =>
                    curr === item.terminalId ? undefined : item.terminalId,
                  )
                }
              >
                <SquareTerminal
                  aria-hidden="true"
                  className={`size-3.5 shrink-0 ${isErr ? 'text-status-danger-foreground' : 'text-focus'}`}
                  strokeWidth={1.85}
                />
                <span className="shrink-0 font-medium whitespace-nowrap text-primary">{title}</span>
                {command ? (
                  <span className="max-w-[132px] truncate font-mono text-[11px] text-secondary">
                    {command}
                  </span>
                ) : null}
                <TerminalStatusBadge
                  state={state}
                  exitCode={exitCode}
                  hasActiveChild={hasActiveChild}
                  closedSnapshot={closedSnapshot}
                />
              </button>
              <button
                type="button"
                disabled={disabled}
                aria-label={t('conversation.terminal.remove_aria', { title })}
                className="grid size-[18px] shrink-0 cursor-pointer place-items-center rounded text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
                onClick={(event) => {
                  event.stopPropagation()
                  if (previewTerminalId === item.terminalId) setPreviewTerminalId(undefined)
                  onRemove(item.terminalId)
                }}
              >
                <X aria-hidden="true" className="size-3" strokeWidth={2} />
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function SentTerminalAttachmentCards({
  attachments,
  hasBodyText,
}: {
  attachments: readonly TerminalAttachmentSnapshot[]
  hasBodyText: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())

  if (!attachments.length) return null

  const toggle = (key: string): void => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div
      className={`flex flex-col gap-1.5 ${hasBodyText ? 'mb-2' : ''}`}
      data-pact-sent-terminal-cards
    >
      {attachments.map((snap, index) => {
        const key = `${snap.terminalId}:${index}`
        const open = expandedIds.has(key)
        const bytesLabel = formatTerminalBytesLabel(snap.excerpt)
        const displayTitle = resolveTerminalDisplayTitle(snap, t)

        return (
          <div
            key={key}
            data-pact-sent-terminal-card={snap.terminalId}
            className="overflow-hidden rounded-[10px] border border-border-strong bg-surface-raised/65"
          >
            <button
              type="button"
              aria-expanded={open}
              aria-label={t('conversation.terminal.toggle_snapshot_aria', { title: displayTitle })}
              className="flex w-full cursor-pointer items-center justify-between gap-2.5 px-2.5 py-1.5 text-left text-caption transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus"
              onClick={() => toggle(key)}
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span aria-hidden="true" className="inline-flex shrink-0 text-tertiary">
                  {open ? (
                    <ChevronDown className="size-3.5" strokeWidth={1.9} />
                  ) : (
                    <ChevronRight className="size-3.5" strokeWidth={1.9} />
                  )}
                </span>
                <SquareTerminal
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-focus"
                  strokeWidth={1.85}
                />
                <span className="shrink-0 font-medium whitespace-nowrap text-primary">
                  {displayTitle}
                </span>
                {snap.command ? (
                  <span className="min-w-0 truncate font-mono text-[11.5px] text-secondary">
                    {snap.command}
                  </span>
                ) : null}
                {snap.worktreeBranch ? (
                  <span className="hidden max-w-28 shrink-0 truncate rounded border border-border bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-secondary sm:inline-block">
                    {snap.worktreeBranch}
                  </span>
                ) : null}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5">
                {snap.truncated ? (
                  <span className="rounded border border-border bg-surface-muted px-1 py-0.5 font-mono text-[10px] text-tertiary">
                    {t('conversation.terminal.truncated_tail')}
                  </span>
                ) : null}
                <span className="font-mono text-[11px] text-tertiary tabular-nums">
                  {bytesLabel}
                </span>
                <TerminalStatusBadge state={snap.state} exitCode={snap.exitCode} />
              </span>
            </button>
            {open ? (
              <ScrollArea
                axis="y"
                inset="compact"
                data-pact-sent-terminal-body={snap.terminalId}
                className="max-h-44 border-t border-border bg-code-block px-2.5 py-2"
                viewportClassName="font-mono text-[11.5px] leading-relaxed text-code-foreground"
              >
                {snap.excerpt ? (
                  <pre className="m-0 whitespace-pre-wrap break-words font-mono">
                    {snap.excerpt}
                  </pre>
                ) : (
                  <span className="text-tertiary">{t('conversation.terminal.snapshot_empty')}</span>
                )}
              </ScrollArea>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
