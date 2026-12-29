/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Command palette uses ARIA combobox/listbox/option with structured rich rows that native <select>/<option> cannot render. */
import {
  FileCode2,
  FileText,
  GitBranch,
  MessageSquare,
  MessagesSquare,
  Search,
  TextQuote,
  X,
} from 'lucide-react'
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'

import type {
  CollaborationSession,
  SessionCatalogCursor,
  SupportedUiLocale,
  WorkspaceSearchHit,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { WORKSPACE_SEARCH_QUERY_MAX_CHARS } from '@pact/contracts'
import { getCachedDateTimeFormat } from '@pact/i18n/renderer'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
// oxlint-disable-next-line import/no-unassigned-import -- Scoped modal and highlight styling.
import './workspace-search.css'

const SEARCH_DEBOUNCE_MS = 100
const MAX_RECENT_SESSIONS = 8
const MAX_RECENT_CATALOG_PAGES = 16
const RECENT_CATALOG_DEADLINE_MS = 1_500

function clampSearchQuery(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= WORKSPACE_SEARCH_QUERY_MAX_CHARS) return trimmed
  let end = WORKSPACE_SEARCH_QUERY_MAX_CHARS
  const lastUnit = trimmed.charCodeAt(end - 1)
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    end -= 1
  }
  return trimmed.slice(0, end).trimEnd()
}

interface SearchPaletteEntry {
  readonly id: string
  readonly group: string
  readonly hit: WorkspaceSearchHit
  readonly isSideChat: boolean
  readonly monoTitle: boolean
  readonly meta: string
  readonly snippet: string
  readonly snippetMatchStart?: number | undefined
}

interface SearchQueryResult {
  readonly query: string
  readonly hits: WorkspaceSearchHit[]
  readonly error?: string
}

export interface WorkspaceSearchModalProps {
  open: boolean
  projectId: string | undefined
  activeSessionId?: string | undefined
  sessions: readonly CollaborationSession[]
  onClose: () => void
  onSelectHit: (hit: WorkspaceSearchHit) => void
}

function groupLabelForHit(hit: WorkspaceSearchHit, t: I18nRuntime['t']): string {
  switch (hit.kind) {
    case 'session':
      return t('search.group.sessions')
    case 'message':
    case 'comment':
      return t('search.group.messages')
    case 'plan':
    case 'review_finding':
      return t('search.group.plans_reviews')
    case 'worktree':
      return t('search.group.branches')
    case 'file':
      return t('search.group.files')
    default:
      return t('search.group.results')
  }
}

function formatRelativeTime(
  iso: string | undefined,
  locale: SupportedUiLocale,
  t: I18nRuntime['t'],
): string {
  if (!iso) return ''
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return t('search.time.just_now')
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t('search.time.minutes_ago', { count: diffMin })
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return t('search.time.hours_ago', { count: diffHours })
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays === 1) return t('search.time.yesterday')
  if (diffDays < 7) return t('search.time.days_ago', { count: diffDays })
  return getCachedDateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(timestamp)
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function findFirstTokenMatch(
  text: string,
  tokens: readonly string[],
): { start: number; length: number } | undefined {
  if (!text || tokens.length === 0) return undefined
  const lower = text.toLowerCase()
  const safeDirectOffsets = lower.length === text.length
  let best: { start: number; length: number } | undefined
  for (const token of tokens) {
    if (!token) continue
    if (safeDirectOffsets) {
      const lowerToken = token.toLowerCase()
      if (lowerToken.length === token.length) {
        const idx = lower.indexOf(lowerToken)
        if (idx !== -1 && (!best || idx < best.start)) {
          best = { start: idx, length: token.length }
        }
        continue
      }
    }
    const match = new RegExp(escapeRegExp(token), 'iu').exec(text)
    if (match && match[0].length > 0 && (!best || match.index < best.start)) {
      best = { start: match.index, length: match[0].length }
    }
  }
  return best
}

function renderHighlightedRange(
  text: string,
  matchStart: number | undefined,
  matchLength: number | undefined,
): ReactNode {
  if (
    matchStart === undefined ||
    matchLength === undefined ||
    matchLength <= 0 ||
    matchStart < 0 ||
    matchStart + matchLength > text.length
  ) {
    return text
  }
  let start = matchStart
  let end = matchStart + matchLength
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) {
    start -= 1
  }
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) {
    end += 1
  }
  return (
    <>
      {text.slice(0, start)}
      <mark className="pact-search-mark">{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  )
}

function renderHighlightedTokens(text: string, tokens: readonly string[]): ReactNode {
  const best = findFirstTokenMatch(text, tokens)
  return best ? renderHighlightedRange(text, best.start, best.length) : text
}

function renderCenteredSnippet(
  snippet: string,
  matchStart: number | undefined,
  matchLength: number | undefined,
  tokens: readonly string[],
): ReactNode {
  let start = matchStart
  let length = matchLength
  if (start === undefined || length === undefined || length <= 0) {
    const best = findFirstTokenMatch(snippet, tokens)
    if (best) {
      start = best.start
      length = best.length
    }
  }
  if (start === undefined || length === undefined || length <= 0) {
    return snippet
  }
  if (start > 28) {
    const lead = 20
    let windowStart = start - lead
    if (windowStart > 0 && isLowSurrogate(snippet.charCodeAt(windowStart))) {
      windowStart -= 1
    }
    const sliced = `…${snippet.slice(windowStart)}`
    return renderHighlightedRange(sliced, start - windowStart + 1, length)
  }
  return renderHighlightedRange(snippet, start, length)
}

function HitIcon({
  kind,
  isSideChat,
}: {
  kind: WorkspaceSearchHit['kind']
  isSideChat: boolean
}): React.JSX.Element {
  if (kind === 'session') {
    return isSideChat ? (
      <MessagesSquare className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
    ) : (
      <MessageSquare className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
    )
  }
  if (kind === 'message' || kind === 'comment') {
    return <TextQuote className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
  }
  if (kind === 'plan' || kind === 'review_finding') {
    return <FileText className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
  }
  if (kind === 'worktree') {
    return <GitBranch className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
  }
  return <FileCode2 className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
}

export function WorkspaceSearchModal({
  open,
  projectId,
  activeSessionId,
  sessions,
  onClose,
  onSelectHit,
}: WorkspaceSearchModalProps): React.JSX.Element | null {
  if (!open || !projectId) return null
  return (
    <WorkspaceSearchDialog
      key={projectId}
      projectId={projectId}
      activeSessionId={activeSessionId}
      sessions={sessions}
      onClose={onClose}
      onSelectHit={onSelectHit}
    />
  )
}

interface WorkspaceSearchDialogProps {
  projectId: string
  activeSessionId?: string | undefined
  sessions: readonly CollaborationSession[]
  onClose: () => void
  onSelectHit: (hit: WorkspaceSearchHit) => void
}

function WorkspaceSearchDialog({
  projectId,
  activeSessionId,
  sessions,
  onClose,
  onSelectHit,
}: WorkspaceSearchDialogProps): React.JSX.Element {
  const { locale, t } = useI18n()
  const [draftValue, setDraftValue] = useState('')
  const [committedQuery, setCommittedQuery] = useState('')
  const [searchResult, setSearchResult] = useState<SearchQueryResult | undefined>()
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [catalogSessions, setCatalogSessions] = useState<readonly CollaborationSession[]>([])
  const [catalogHydrated, setCatalogHydrated] = useState(() => !window.pact?.getSessionCatalog)

  const inputRef = useRef<HTMLInputElement>(null)
  const clearButtonRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const skipFocusRestoreRef = useRef(false)
  const composingRef = useRef(false)
  const requestSeqRef = useRef(0)
  const listboxId = useId()

  // Save/restore focus around modal mount/unmount and dismiss top-layer popovers (e.g. `@`/`/` menus).
  useLayoutEffect(() => {
    try {
      for (const node of document.querySelectorAll('[popover]:popover-open')) {
        if (node instanceof HTMLElement && typeof node.hidePopover === 'function') {
          node.hidePopover()
        }
      }
    } catch {
      // Browsers without :popover-open selector support ignore top-layer dismissal.
    }
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    skipFocusRestoreRef.current = false
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      requestSeqRef.current += 1
      const target = previousFocusRef.current
      previousFocusRef.current = null
      if (!skipFocusRestoreRef.current && target && target.isConnected) {
        target.focus({ preventScroll: true })
      }
      skipFocusRestoreRef.current = false
    }
  }, [])

  // Dismiss on Escape and trap Tab/Shift+Tab focus inside the aria-modal dialog.
  useEffect(() => {
    const handleWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || composingRef.current || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key === 'Tab') {
        event.preventDefault()
        const input = inputRef.current
        const clearBtn = clearButtonRef.current
        if (!input) return
        if (!clearBtn) {
          input.focus({ preventScroll: true })
          return
        }
        const next = document.activeElement === input ? clearBtn : input
        next.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', handleWindowKeyDown, true)
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true)
  }, [onClose])

  const trimmedQuery = clampSearchQuery(committedQuery)

  // Hydrate recent root sessions across bounded pages of the authoritative project
  // catalog so collapsed groups and sidebar-hidden sessions still rank by recency.
  useEffect(() => {
    if (!window.pact?.getSessionCatalog) return undefined
    let cancelled = false
    void (async () => {
      const deadline = Date.now() + RECENT_CATALOG_DEADLINE_MS
      const collected: CollaborationSession[] = []
      let cursor: SessionCatalogCursor | undefined
      let retriedConflict = false
      for (let pageIndex = 0; pageIndex < MAX_RECENT_CATALOG_PAGES; pageIndex += 1) {
        if (cancelled || Date.now() >= deadline) break
        // oxlint-disable-next-line no-await-in-loop -- Cursor pagination requires each page's nextCursor sequentially.
        const result = await (
          cursor
            ? window.pact.getSessionCatalog(projectId, cursor)
            : window.pact.getSessionCatalog(projectId)
        ).catch(() => undefined)
        if (cancelled || !result) break
        if (!result.ok) {
          if (result.error.code === 'CONFLICT' && !retriedConflict) {
            retriedConflict = true
            collected.length = 0
            cursor = undefined
            continue
          }
          break
        }
        collected.push(...result.value.sessions)
        setCatalogSessions([...collected])
        if (!result.value.nextCursor) break
        cursor = result.value.nextCursor
      }
      if (!cancelled) {
        setCatalogHydrated(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId])

  // Debounced single-flight workspace search (never runs during active IME composition).
  useEffect(() => {
    if (!trimmedQuery) {
      requestSeqRef.current += 1
      return undefined
    }

    const seq = ++requestSeqRef.current
    const timer = window.setTimeout(() => {
      void window.pact
        .searchWorkspace({
          projectId,
          ...(activeSessionId ? { activeSessionId } : {}),
          query: trimmedQuery,
        })
        .then(
          (result) => {
            if (seq !== requestSeqRef.current) return undefined
            if (!result.ok) {
              setSearchResult({ query: trimmedQuery, hits: [], error: result.error.message })
              return undefined
            }
            setSearchResult({ query: trimmedQuery, hits: result.value.hits })
            setSelectedIndex(0)
            return undefined
          },
          () => {
            if (seq !== requestSeqRef.current) return undefined
            setSearchResult({
              query: trimmedQuery,
              hits: [],
              error: t('search.error.unavailable'),
            })
            return undefined
          },
        )
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
    }
  }, [projectId, activeSessionId, trimmedQuery, t])

  const searching = Boolean(trimmedQuery && searchResult?.query !== trimmedQuery)
  const error =
    trimmedQuery && searchResult?.query === trimmedQuery ? searchResult.error : undefined
  const remoteHits = useMemo(
    () => (trimmedQuery && searchResult ? searchResult.hits : []),
    [trimmedQuery, searchResult],
  )

  const queryTokens = useMemo(
    () => (trimmedQuery ? trimmedQuery.split(/\s+/u).filter(Boolean) : []),
    [trimmedQuery],
  )

  const recentEntries = useMemo<SearchPaletteEntry[]>(() => {
    const byId = new Map<string, CollaborationSession>()
    for (const session of catalogSessions) {
      if (
        session.projectId === projectId &&
        session.status !== 'archived' &&
        !session.parentSessionId
      ) {
        byId.set(session.id, session)
      }
    }
    for (const session of sessions) {
      if (session.projectId !== projectId || session.parentSessionId) continue
      if (session.status === 'archived') {
        byId.delete(session.id)
        continue
      }
      const existing = byId.get(session.id)
      if (!existing || session.updatedAt >= existing.updatedAt) {
        byId.set(session.id, session)
      }
    }
    return [...byId.values()]
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_RECENT_SESSIONS)
      .map((session) => ({
        id: `recent:${session.id}`,
        group: t('search.group.recent'),
        isSideChat: false,
        monoTitle: false,
        meta: formatRelativeTime(session.updatedAt, locale, t),
        snippet: '',
        hit: {
          id: `session:${session.id}`,
          kind: 'session',
          projectId: session.projectId,
          sessionId: session.id,
          title: session.title,
          ...(session.titlePlaceholderKind
            ? { titlePlaceholderKind: session.titlePlaceholderKind }
            : {}),
          snippet: '',
          updatedAt: session.updatedAt,
        },
      }))
  }, [projectId, sessions, catalogSessions, locale, t])

  const resultEntries = useMemo<SearchPaletteEntry[]>(() => {
    if (!trimmedQuery) return recentEntries
    return remoteHits.map((hit) => {
      let snippet = ''
      let snippetMatchStart: number | undefined
      if (hit.kind === 'worktree') {
        if (hit.worktreeBaseRef && hit.worktreeOwnerTitle) {
          const ownerTitle = resolveDisplayTitle(
            hit.worktreeOwnerTitle,
            hit.worktreeOwnerPlaceholderKind,
            t,
          )
          snippet = `${hit.worktreeBaseRef} · ${ownerTitle}`
        } else {
          snippet = hit.subtitle ?? ''
        }
      } else if (hit.kind !== 'file') {
        const leadingTrim = hit.snippet.length - hit.snippet.trimStart().length
        const candidate = hit.snippet.trim()
        snippet = candidate && candidate !== hit.title.trim() ? candidate : ''
        if (snippet && hit.matchStart !== undefined) {
          const adjusted = hit.matchStart - leadingTrim
          if (adjusted >= 0) snippetMatchStart = adjusted
        }
      }
      return {
        id: hit.id,
        group: groupLabelForHit(hit, t),
        hit,
        isSideChat: Boolean(hit.parentSessionId),
        monoTitle: hit.kind === 'file' || hit.kind === 'worktree',
        meta:
          hit.kind === 'file' ? (hit.subtitle ?? '') : formatRelativeTime(hit.updatedAt, locale, t),
        snippet,
        ...(snippetMatchStart !== undefined ? { snippetMatchStart } : {}),
      }
    })
  }, [trimmedQuery, recentEntries, remoteHits, locale, t])

  const groupedEntries = useMemo(() => {
    const groups: Array<{
      label: string
      items: Array<{ entry: SearchPaletteEntry; index: number }>
    }> = []
    const groupMap = new Map<string, Array<{ entry: SearchPaletteEntry; index: number }>>()
    for (const [index, entry] of resultEntries.entries()) {
      let bucket = groupMap.get(entry.group)
      if (!bucket) {
        bucket = []
        groupMap.set(entry.group, bucket)
        groups.push({ label: entry.group, items: bucket })
      }
      bucket.push({ entry, index })
    }
    return groups
  }, [resultEntries])

  const safeSelectedIndex =
    resultEntries.length === 0 ? -1 : Math.min(selectedIndex, resultEntries.length - 1)

  useEffect(() => {
    if (safeSelectedIndex < 0) return
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-search-index="${safeSelectedIndex}"]`,
    )
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [safeSelectedIndex])

  const handleSelectIndex = (index: number): void => {
    const target = resultEntries[index]
    if (!target) return
    skipFocusRestoreRef.current = true
    onSelectHit(target.hit)
    onClose()
  }

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) {
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (resultEntries.length > 0) {
        setSelectedIndex((current) => (current + 1) % resultEntries.length)
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (resultEntries.length > 0) {
        setSelectedIndex((current) => (current - 1 + resultEntries.length) % resultEntries.length)
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (safeSelectedIndex >= 0) {
        handleSelectIndex(safeSelectedIndex)
      }
    }
  }

  const activeDescendantId =
    safeSelectedIndex >= 0 ? `${listboxId}-opt-${safeSelectedIndex}` : undefined

  return createPortal(
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- Backdrop click dismisses modal; Escape handled globally while open.
    <div
      className="pact-search-backdrop"
      data-testid="workspace-search-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <dialog
        open
        className="pact-search-dialog"
        aria-modal="true"
        aria-label={t('nav.search_aria')}
        data-testid="workspace-search-dialog"
      >
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
          <Search
            className="size-4 shrink-0 text-secondary"
            strokeWidth={1.75}
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeDescendantId}
            aria-autocomplete="list"
            aria-label={t('search.input_aria')}
            autoComplete="off"
            spellCheck={false}
            maxLength={WORKSPACE_SEARCH_QUERY_MAX_CHARS}
            placeholder={t('search.input_placeholder')}
            value={draftValue}
            className="min-w-0 flex-1 border-0 bg-transparent text-[15px] leading-snug text-primary caret-focus outline-none placeholder:text-tertiary"
            onKeyDown={handleInputKeyDown}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false
              const value = event.currentTarget.value
              setDraftValue(value)
              setCommittedQuery(value)
              if (!clampSearchQuery(value)) setSearchResult(undefined)
              setSelectedIndex(0)
            }}
            onChange={(event) => {
              const value = event.target.value
              setDraftValue(value)
              const nativeComposing =
                'isComposing' in event.nativeEvent && Boolean(event.nativeEvent.isComposing)
              if (!composingRef.current && !nativeComposing) {
                setCommittedQuery(value)
                if (!clampSearchQuery(value)) setSearchResult(undefined)
                setSelectedIndex(0)
              }
            }}
          />
          {draftValue.length > 0 && (
            <button
              ref={clearButtonRef}
              type="button"
              aria-label={t('search.clear_aria')}
              className="grid size-6 shrink-0 place-items-center rounded-md text-secondary transition-colors duration-100 hover:bg-row-hover hover:text-primary"
              onClick={() => {
                composingRef.current = false
                setDraftValue('')
                setCommittedQuery('')
                setSearchResult(undefined)
                setSelectedIndex(0)
                inputRef.current?.focus({ preventScroll: true })
              }}
            >
              <X className="size-3.5" strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>

        <ScrollArea
          axis="y"
          inset="compact"
          viewportRef={listRef}
          id={listboxId}
          role="listbox"
          aria-label={t('search.results_aria')}
          className="min-h-[120px] flex-1 py-1.5"
        >
          {error ? (
            <output className="block px-5 py-10 text-center text-body text-secondary">
              {error}
            </output>
          ) : resultEntries.length === 0 ? (
            !trimmedQuery && !catalogHydrated ? null : (
              <output className="block px-5 py-10 text-center text-body text-secondary">
                {trimmedQuery
                  ? searching
                    ? t('search.searching')
                    : t('search.no_results', { query: trimmedQuery })
                  : t('search.no_recent')}
              </output>
            )
          ) : (
            groupedEntries.map((group) => (
              <Fragment key={group.label}>
                <div className="px-4 pt-2 pb-1 text-[11px] font-medium text-tertiary">
                  {group.label}
                </div>
                {group.items.map(({ entry, index }) => {
                  const selected = index === safeSelectedIndex
                  const { hit } = entry
                  return (
                    <button
                      key={entry.id}
                      id={`${listboxId}-opt-${index}`}
                      type="button"
                      tabIndex={-1}
                      role="option"
                      aria-selected={selected}
                      data-search-index={index}
                      data-search-kind={hit.kind}
                      className={`mx-1.5 flex w-[calc(100%-0.75rem)] items-center gap-2.5 rounded-control px-2.5 py-2 text-left transition-colors duration-75 ${
                        selected
                          ? 'bg-accent-soft text-primary'
                          : 'bg-transparent text-primary hover:bg-row-hover'
                      }`}
                      onMouseEnter={() => setSelectedIndex(index)}
                      onClick={() => handleSelectIndex(index)}
                    >
                      <span className={selected ? 'text-focus' : 'text-secondary'}>
                        <HitIcon kind={hit.kind} isSideChat={entry.isSideChat} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={`truncate font-medium ${
                                entry.monoTitle ? 'font-mono text-[12.5px]' : 'text-[13.5px]'
                              }`}
                            >
                              {renderHighlightedTokens(
                                resolveDisplayTitle(hit.title, hit.titlePlaceholderKind, t),
                                queryTokens,
                              )}
                            </span>
                            {hit.archived && (
                              <span className="shrink-0 rounded-control bg-surface-muted px-1.5 py-0.5 text-[11px] leading-none font-medium text-secondary">
                                {t('search.badge.archived')}
                              </span>
                            )}
                            {entry.isSideChat && (
                              <span className="shrink-0 rounded-pill bg-speaker-agy px-1.5 py-0.5 text-[11px] leading-none font-medium text-speaker-agy-foreground">
                                {t('search.badge.side_chat')}
                              </span>
                            )}
                          </span>
                          {entry.meta && (
                            <span
                              className={`shrink-0 truncate whitespace-nowrap text-tertiary ${
                                hit.kind === 'file'
                                  ? 'max-w-[45%] font-mono text-[11px]'
                                  : 'text-[11.5px]'
                              }`}
                            >
                              {hit.kind === 'file'
                                ? renderHighlightedTokens(entry.meta, queryTokens)
                                : entry.meta}
                            </span>
                          )}
                        </span>
                        {entry.snippet && (
                          <span className="truncate text-[12.5px] text-secondary">
                            {hit.kind === 'worktree'
                              ? renderHighlightedTokens(entry.snippet, queryTokens)
                              : renderCenteredSnippet(
                                  entry.snippet,
                                  entry.snippetMatchStart,
                                  hit.matchLength,
                                  queryTokens,
                                )}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </Fragment>
            ))
          )}
        </ScrollArea>

        <div className="flex items-center gap-3.5 border-t border-border bg-surface px-4 py-2 text-[11.5px] text-tertiary">
          <span className="inline-flex items-center gap-1.5">
            <span className="pact-search-kbd">↑↓</span>
            <span>{t('search.hint.navigate')}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="pact-search-kbd">↵</span>
            <span>{t('search.hint.open')}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="pact-search-kbd">Esc</span>
            <span>{t('common.close')}</span>
          </span>
        </div>
      </dialog>
    </div>,
    document.body,
  )
}
