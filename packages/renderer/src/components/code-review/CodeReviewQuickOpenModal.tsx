import { Code2, FileCode2, Hash, Search, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import {
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  WORKSPACE_SEARCH_QUERY_MAX_CHARS,
  type CodeSourceKind,
  type CodeSymbolItem,
  type WorkspaceFileSearchHit,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export interface CodeReviewQuickOpenModalProps {
  readonly open: boolean
  readonly initialPrefix?: '' | '@' | '#' | ':' | undefined
  readonly projectId: string
  readonly sessionId: string
  readonly leaseId?: string | undefined
  readonly activePath?: string | undefined
  readonly activeContentHash?: string | undefined
  readonly activeSourceKind?: CodeSourceKind | undefined
  readonly onClose: () => void
  readonly onSelectFile: (
    path: string,
    location?: { readonly line?: number | undefined; readonly column?: number | undefined },
  ) => void
  readonly onSelectDependencyTarget?: (target: {
    readonly targetId: string
    readonly displayName: string
    readonly packageLabel?: string | undefined
    readonly languageId?: string | undefined
    readonly line?: number | undefined
    readonly column?: number | undefined
  }) => void
  readonly onGoToLine?: (line: number) => void
}

function isImeComposing(event: KeyboardEvent | React.KeyboardEvent): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event
  return native.isComposing || native.keyCode === 229
}

type QuickOpenMode = 'files' | 'outline' | 'workspace_symbols' | 'line'

interface QuickOpenEntry {
  readonly key: string
  readonly primary: string
  readonly secondary?: string | undefined
  readonly badge?: string | undefined
  readonly kind: 'file' | 'symbol' | 'line'
  readonly onSelect: () => void
}

const SYMBOL_KIND_BADGE: Record<number, string> = {
  2: 'mod',
  5: 'cls',
  6: 'mth',
  7: 'prop',
  8: 'fld',
  9: 'ctor',
  10: 'enum',
  11: 'ifc',
  12: 'fn',
  13: 'var',
  14: 'const',
  23: 'type',
  26: 'type',
}

let symbolOpSeq = 0

export function CodeReviewQuickOpenModal({
  open,
  initialPrefix = '',
  projectId,
  sessionId,
  leaseId,
  activePath,
  activeContentHash,
  activeSourceKind,
  onClose,
  onSelectFile,
  onSelectDependencyTarget,
  onGoToLine,
}: CodeReviewQuickOpenModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [query, setQuery] = useState<string>(initialPrefix)
  const [prevOpenKey, setPrevOpenKey] = useState<string>(`${open ? '1' : '0'}:${initialPrefix}`)
  const openKey = `${open ? '1' : '0'}:${initialPrefix}`
  if (openKey !== prevOpenKey) {
    setPrevOpenKey(openKey)
    if (open) {
      setQuery(initialPrefix)
    }
  }
  const [fileState, setFileState] = useState<
    { readonly key: string; readonly hits: readonly WorkspaceFileSearchHit[] } | undefined
  >(undefined)
  const [symbolState, setSymbolState] = useState<
    | {
        readonly key: string
        readonly symbols: readonly CodeSymbolItem[]
        readonly truncated: boolean
        readonly unavailable: boolean
      }
    | undefined
  >(undefined)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const requestSeqRef = useRef(0)
  const activeOpIdRef = useRef<string | undefined>(undefined)
  const onCloseRef = useRef(onClose)
  const listboxId = useId()

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    if (!open) return undefined
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frameId = window.requestAnimationFrame(() => {
      const input = inputRef.current
      if (!input) return
      input.focus()
      const len = input.value.length
      input.setSelectionRange(len, len)
    })
    const onGlobalKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposing(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
      } else if (event.key === 'Tab' && dialogRef.current) {
        const focusables = [
          ...dialogRef.current.querySelectorAll<HTMLElement>(
            'input:not(:disabled), button:not(:disabled)',
          ),
        ]
        if (focusables.length === 0) return
        const idx = focusables.findIndex((el) => el === document.activeElement)
        event.preventDefault()
        const nextIdx = event.shiftKey
          ? idx <= 0
            ? focusables.length - 1
            : idx - 1
          : (idx + 1) % focusables.length
        focusables[nextIdx]?.focus()
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown, true)
    return () => {
      window.cancelAnimationFrame(frameId)
      window.removeEventListener('keydown', onGlobalKeyDown, true)
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [open])

  const boundedQuery = query.slice(0, WORKSPACE_SEARCH_QUERY_MAX_CHARS)
  const mode: QuickOpenMode = boundedQuery.startsWith('@')
    ? 'outline'
    : boundedQuery.startsWith('#')
      ? 'workspace_symbols'
      : boundedQuery.startsWith(':')
        ? 'line'
        : 'files'

  // Extract optional `path:line` syntax in plain file mode
  const fileLineMatch = mode === 'files' ? /^(.*?):(\d+)$/u.exec(boundedQuery.trim()) : null
  const fileQuery = fileLineMatch ? fileLineMatch[1]!.trim() : boundedQuery
  const fileTargetLine = fileLineMatch ? Math.max(1, Number(fileLineMatch[2])) : undefined

  const fileRequestKey = `${projectId}:${sessionId}:${fileQuery}`
  const symbolFilterText = mode === 'outline' ? boundedQuery.slice(1).trim().toLowerCase() : ''
  const workspaceSymbolQuery = mode === 'workspace_symbols' ? boundedQuery.slice(1).trim() : ''
  const symbolRequestKey =
    mode === 'outline'
      ? `doc:${sessionId}:${leaseId ?? ''}:${activePath ?? ''}:${activeContentHash ?? ''}`
      : mode === 'workspace_symbols'
        ? `ws:${sessionId}:${leaseId ?? ''}:${workspaceSymbolQuery}`
        : ''

  // Fetch workspace files in plain mode
  useEffect(() => {
    if (!open || mode !== 'files') return undefined
    const seq = ++requestSeqRef.current
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await window.pact.searchWorkspaceFiles?.({
            projectId,
            activeSessionId: sessionId,
            query: fileQuery,
            limit: WORKSPACE_FILE_MENTION_MAX_RESULTS,
          })
          if (seq !== requestSeqRef.current) return
          setFileState({
            key: fileRequestKey,
            hits: result?.ok ? result.value.hits : [],
          })
          setSelectedIndex(0)
        } catch {
          if (seq === requestSeqRef.current) {
            setFileState({ key: fileRequestKey, hits: [] })
          }
        }
      })()
    }, 80)
    return () => window.clearTimeout(timer)
  }, [fileQuery, fileRequestKey, mode, open, projectId, sessionId])

  const symbolUnavailable =
    (mode === 'outline' || mode === 'workspace_symbols') &&
    (!leaseId || (mode === 'outline' && (!activePath || !activeContentHash || !activeSourceKind)))

  // Fetch document (@) or workspace (#) symbols via Code Intelligence
  useEffect(() => {
    if (
      !open ||
      (mode !== 'outline' && mode !== 'workspace_symbols') ||
      symbolUnavailable ||
      !leaseId
    ) {
      return undefined
    }
    const seq = ++requestSeqRef.current
    const prevOp = activeOpIdRef.current
    if (prevOp) {
      void window.pact
        .cancelCodeIntelligenceRequest?.({ sessionId, leaseId, operationId: prevOp })
        .catch(() => undefined)
      activeOpIdRef.current = undefined
    }
    const timer = window.setTimeout(
      () => {
        const operationId = `qo-sym-${Date.now().toString(36)}-${++symbolOpSeq}`
        activeOpIdRef.current = operationId
        void (async () => {
          try {
            const res =
              mode === 'outline'
                ? await window.pact.readCodeSymbols?.({
                    sessionId,
                    leaseId,
                    operationId,
                    kind: 'document',
                    relativePath: activePath,
                    contentHash: activeContentHash,
                    sourceKind: activeSourceKind,
                  })
                : await window.pact.readCodeSymbols?.({
                    sessionId,
                    leaseId,
                    operationId,
                    kind: 'workspace',
                    query: workspaceSymbolQuery,
                  })
            if (seq !== requestSeqRef.current) return
            if (res?.ok) {
              setSymbolState({
                key: symbolRequestKey,
                symbols: res.value.symbols,
                truncated: res.value.truncated,
                unavailable: Boolean(res.value.unsupportedReason),
              })
            } else {
              setSymbolState({
                key: symbolRequestKey,
                symbols: [],
                truncated: false,
                unavailable: true,
              })
            }
            setSelectedIndex(0)
          } catch {
            if (seq === requestSeqRef.current) {
              setSymbolState({
                key: symbolRequestKey,
                symbols: [],
                truncated: false,
                unavailable: true,
              })
            }
          } finally {
            if (activeOpIdRef.current === operationId) activeOpIdRef.current = undefined
          }
        })()
      },
      mode === 'outline' ? 20 : 120,
    )
    return () => {
      window.clearTimeout(timer)
      const inFlight = activeOpIdRef.current
      if (inFlight) {
        void window.pact
          .cancelCodeIntelligenceRequest?.({ sessionId, leaseId, operationId: inFlight })
          .catch(() => undefined)
        activeOpIdRef.current = undefined
      }
    }
  }, [
    activeContentHash,
    activePath,
    activeSourceKind,
    leaseId,
    mode,
    open,
    sessionId,
    symbolRequestKey,
    symbolUnavailable,
    workspaceSymbolQuery,
  ])

  const parsedLineNumber = useMemo(() => {
    if (mode !== 'line') return undefined
    const raw = boundedQuery.slice(1).trim()
    if (!/^\d+$/u.test(raw)) return undefined
    const n = Number(raw)
    return n >= 1 ? n : undefined
  }, [boundedQuery, mode])

  const isFresh =
    mode === 'line'
      ? true
      : mode === 'files'
        ? fileState?.key === fileRequestKey
        : symbolState?.key === symbolRequestKey

  const entries: readonly QuickOpenEntry[] = useMemo(() => {
    if (mode === 'line') {
      if (!parsedLineNumber) return []
      return [
        {
          key: `line:${parsedLineNumber}`,
          primary: t('code_review.quick_open.goto_line_prompt', { line: parsedLineNumber }),
          secondary: activePath,
          kind: 'line',
          onSelect: () => {
            onGoToLine?.(parsedLineNumber)
            onClose()
          },
        },
      ]
    }
    if (mode === 'files') {
      const hits = fileState?.key === fileRequestKey ? fileState.hits : []
      return hits.map((hit) => ({
        key: `file:${hit.path}`,
        primary: hit.name,
        secondary: hit.parentDir,
        badge: hit.gitStatus,
        kind: 'file',
        onSelect: () => {
          if (fileTargetLine) onSelectFile(hit.path, { line: fileTargetLine })
          else onSelectFile(hit.path)
          onClose()
        },
      }))
    }
    const rawSymbols = symbolState?.key === symbolRequestKey ? symbolState.symbols : []
    const filtered =
      mode === 'outline' && symbolFilterText
        ? rawSymbols.filter(
            (sym) =>
              sym.name.toLowerCase().includes(symbolFilterText) ||
              (sym.containerName?.toLowerCase().includes(symbolFilterText) ?? false),
          )
        : rawSymbols
    return filtered.map((sym, index) => {
      const line = sym.target.selectionRange.start.line + 1
      const column = sym.target.selectionRange.start.character + 1
      const locationLabel =
        sym.target.kind === 'workspace'
          ? `${sym.target.relativePath}:${line}`
          : `${sym.target.displayName}:${line}`
      return {
        key: `sym:${index}:${sym.name}:${locationLabel}`,
        primary: sym.name,
        secondary: sym.containerName ? `${sym.containerName} · ${locationLabel}` : locationLabel,
        badge: SYMBOL_KIND_BADGE[sym.kind],
        kind: 'symbol',
        onSelect: () => {
          if (sym.target.kind === 'workspace') {
            onSelectFile(sym.target.relativePath, { line, column })
          } else {
            onSelectDependencyTarget?.({
              targetId: sym.target.targetId,
              displayName: sym.target.displayName,
              packageLabel: sym.target.packageLabel,
              languageId: sym.target.languageId,
              line,
              column,
            })
          }
          onClose()
        },
      }
    })
  }, [
    activePath,
    fileRequestKey,
    fileState,
    fileTargetLine,
    mode,
    onClose,
    onGoToLine,
    onSelectDependencyTarget,
    onSelectFile,
    parsedLineNumber,
    symbolFilterText,
    symbolRequestKey,
    symbolState,
    t,
  ])

  const activeOptionId =
    entries.length > 0 && selectedIndex >= 0 && selectedIndex < entries.length
      ? `${listboxId}-opt-${selectedIndex}`
      : undefined

  useEffect(() => {
    if (!open || !activeOptionId) return
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[id="${CSS.escape(activeOptionId)}"]`,
    )
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [activeOptionId, open])

  if (!open) return null

  const loading = !isFresh
  const showTruncated =
    (mode === 'outline' || mode === 'workspace_symbols') &&
    symbolState?.key === symbolRequestKey &&
    symbolState.truncated

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh]">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        className="fixed inset-0 bg-black/35"
        onClick={onClose}
      />
      <dialog
        ref={dialogRef}
        open
        aria-modal="true"
        aria-label={t('code_review.quick_open.title')}
        data-pact-code-review-quick-open
        data-quick-open-mode={mode}
        className="relative z-10 m-0 w-full max-w-lg overflow-hidden rounded-2xl border border-border-strong bg-surface-raised p-0 text-primary shadow-popover"
      >
        {/* Single VS Code command-palette input: plain = files, @ = outline, # = workspace symbols, : = line */}
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <Search aria-hidden="true" className="size-4 shrink-0 text-tertiary" strokeWidth={1.75} />
          <input
            ref={inputRef}
            type="text"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            maxLength={WORKSPACE_SEARCH_QUERY_MAX_CHARS}
            value={query}
            placeholder={t('code_review.quick_open.placeholder')}
            data-pact-code-review-quick-open-input
            className="min-w-0 flex-1 bg-transparent text-body text-primary outline-none placeholder:text-tertiary"
            onChange={(event) => {
              setQuery(event.target.value)
              setSelectedIndex(0)
            }}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              } else if (event.key === 'ArrowDown') {
                event.preventDefault()
                setSelectedIndex((idx) => (entries.length ? (idx + 1) % entries.length : 0))
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                setSelectedIndex((idx) =>
                  entries.length ? (idx - 1 + entries.length) % entries.length : 0,
                )
              } else if (event.key === 'Enter') {
                if (!isFresh) return
                const selected = entries[selectedIndex]
                if (!selected) return
                event.preventDefault()
                selected.onSelect()
              }
            }}
          />
          <button
            type="button"
            aria-label={t('common.close')}
            className="grid size-6 cursor-pointer place-items-center rounded-md text-tertiary hover:bg-row-hover hover:text-primary"
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
        <div className="max-h-80 overflow-y-auto p-1.5">
          {loading && entries.length === 0 ? (
            <p className="px-3 py-6 text-center text-caption text-tertiary">
              {t('code_review.explorer.loading')}
            </p>
          ) : entries.length === 0 ? (
            <p className="px-3 py-6 text-center text-caption text-tertiary">
              {mode === 'line'
                ? t('code_review.quick_open.goto_line_hint')
                : mode === 'outline'
                  ? symbolState?.unavailable
                    ? t('code_review.quick_open.symbols_unavailable')
                    : t('code_review.quick_open.empty_outline')
                  : mode === 'workspace_symbols'
                    ? symbolState?.unavailable
                      ? t('code_review.quick_open.symbols_unavailable')
                      : t('code_review.quick_open.empty_workspace_symbols')
                    : t('code_review.quick_open.empty')}
            </p>
          ) : (
            <>
              <ul id={listboxId} ref={listRef} className="space-y-0.5">
                {entries.map((entry, index) => {
                  const active = index === selectedIndex
                  return (
                    <li key={entry.key} id={`${listboxId}-opt-${index}`}>
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-current={active ? 'true' : undefined}
                        data-pact-quick-open-hit={entry.key.replace(/^(?:file|sym|line):/u, '')}
                        className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-caption transition-colors ${
                          active ? 'bg-accent-soft text-primary' : 'text-primary hover:bg-row-hover'
                        }`}
                        onMouseEnter={() => setSelectedIndex(index)}
                        onClick={entry.onSelect}
                      >
                        {entry.kind === 'symbol' ? (
                          <Code2
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-focus"
                            strokeWidth={1.75}
                          />
                        ) : entry.kind === 'line' ? (
                          <Hash
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-secondary"
                            strokeWidth={1.75}
                          />
                        ) : (
                          <FileCode2
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-secondary"
                            strokeWidth={1.75}
                          />
                        )}
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-medium text-primary">{entry.primary}</span>
                          {entry.secondary ? (
                            <span className="ml-2 font-mono text-[11px] text-tertiary">
                              {entry.secondary}
                            </span>
                          ) : null}
                        </span>
                        {entry.badge ? (
                          <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold text-secondary">
                            {entry.badge}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
              {showTruncated ? (
                <p className="px-3 pt-1.5 pb-1 text-center text-[11px] text-tertiary">
                  {t('code_review.quick_open.truncated_hint', { count: entries.length })}
                </p>
              ) : null}
            </>
          )}
        </div>
      </dialog>
    </div>
  )
}
