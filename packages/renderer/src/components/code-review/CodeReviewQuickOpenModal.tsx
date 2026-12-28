import { FileCode2, Search, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import {
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  WORKSPACE_SEARCH_QUERY_MAX_CHARS,
  type WorkspaceFileSearchHit,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export interface CodeReviewQuickOpenModalProps {
  readonly open: boolean
  readonly projectId: string
  readonly sessionId: string
  readonly onClose: () => void
  readonly onSelectFile: (path: string) => void
}

function isImeComposing(event: KeyboardEvent | React.KeyboardEvent): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event
  return native.isComposing || native.keyCode === 229
}

export function CodeReviewQuickOpenModal({
  open,
  projectId,
  sessionId,
  onClose,
  onSelectFile,
}: CodeReviewQuickOpenModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [resultState, setResultState] = useState<
    { readonly key: string; readonly hits: readonly WorkspaceFileSearchHit[] } | undefined
  >(undefined)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const requestSeqRef = useRef(0)
  const onCloseRef = useRef(onClose)
  const listboxId = useId()

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    if (!open) return undefined
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frameId = window.requestAnimationFrame(() => inputRef.current?.focus())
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
  const requestKey = `${projectId}:${sessionId}:${boundedQuery}`

  useEffect(() => {
    if (!open) return undefined
    const seq = ++requestSeqRef.current
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await window.pact.searchWorkspaceFiles?.({
            projectId,
            activeSessionId: sessionId,
            query: boundedQuery,
            limit: WORKSPACE_FILE_MENTION_MAX_RESULTS,
          })
          if (seq !== requestSeqRef.current) return
          setResultState({
            key: requestKey,
            hits: result?.ok ? result.value.hits : [],
          })
          setSelectedIndex(0)
        } catch {
          if (seq === requestSeqRef.current) {
            setResultState({ key: requestKey, hits: [] })
          }
        }
      })()
    }, 80)
    return () => window.clearTimeout(timer)
  }, [boundedQuery, open, projectId, requestKey, sessionId])

  const isFreshResult = resultState?.key === requestKey
  const hits = isFreshResult ? resultState.hits : []
  const activeOptionId =
    hits.length > 0 && selectedIndex >= 0 && selectedIndex < hits.length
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

  const loading = !isFreshResult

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
        className="relative z-10 m-0 w-full max-w-lg overflow-hidden rounded-2xl border border-border-strong bg-surface-raised p-0 text-primary shadow-popover"
      >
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
                setSelectedIndex((idx) => (hits.length ? (idx + 1) % hits.length : 0))
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                setSelectedIndex((idx) => (hits.length ? (idx - 1 + hits.length) % hits.length : 0))
              } else if (event.key === 'Enter') {
                if (!isFreshResult) return
                const selectedHit = hits[selectedIndex]
                if (!selectedHit) return
                event.preventDefault()
                onSelectFile(selectedHit.path)
                onClose()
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
          {loading && hits.length === 0 ? (
            <p className="px-3 py-6 text-center text-caption text-tertiary">
              {t('code_review.explorer.loading')}
            </p>
          ) : hits.length === 0 ? (
            <p className="px-3 py-6 text-center text-caption text-tertiary">
              {t('code_review.quick_open.empty')}
            </p>
          ) : (
            <ul id={listboxId} ref={listRef} className="space-y-0.5">
              {hits.map((hit, index) => {
                const active = index === selectedIndex
                return (
                  <li key={hit.path} id={`${listboxId}-opt-${index}`}>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-current={active ? 'true' : undefined}
                      data-pact-quick-open-hit={hit.path}
                      className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-caption transition-colors ${
                        active ? 'bg-accent-soft text-primary' : 'text-primary hover:bg-row-hover'
                      }`}
                      onMouseEnter={() => setSelectedIndex(index)}
                      onClick={() => {
                        onSelectFile(hit.path)
                        onClose()
                      }}
                    >
                      <FileCode2
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-secondary"
                        strokeWidth={1.75}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        <span className="font-medium text-primary">{hit.name}</span>
                        {hit.parentDir ? (
                          <span className="ml-2 font-mono text-[11px] text-tertiary">
                            {hit.parentDir}
                          </span>
                        ) : null}
                      </span>
                      {hit.gitStatus ? (
                        <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold text-secondary">
                          {hit.gitStatus}
                        </span>
                      ) : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </dialog>
    </div>
  )
}
