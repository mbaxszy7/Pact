import { FileCode2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type {
  WorkspaceSymbolDefinitionCandidate,
  WorkspaceSymbolDefinitionKind,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

const SYMBOL_KIND_I18N_KEY = {
  function: 'code_review.symbol.kind.function',
  class: 'code_review.symbol.kind.class',
  interface: 'code_review.symbol.kind.interface',
  type: 'code_review.symbol.kind.type',
  const: 'code_review.symbol.kind.const',
  method: 'code_review.symbol.kind.method',
  export: 'code_review.symbol.kind.export',
  definition: 'code_review.symbol.kind.definition',
} as const satisfies Record<WorkspaceSymbolDefinitionKind, string>

export interface CodeReviewSymbolPopoverState {
  readonly symbol: string
  readonly x: number
  readonly y: number
  readonly candidates: readonly WorkspaceSymbolDefinitionCandidate[]
}

export function CodeReviewSymbolPopover({
  state,
  onClose,
  onSelect,
}: {
  readonly state: CodeReviewSymbolPopoverState | undefined
  readonly onClose: () => void
  readonly onSelect: (candidate: WorkspaceSymbolDefinitionCandidate) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const ref = useRef<HTMLDialogElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const [selectedIndex, setSelectedIndex] = useState(0)

  useEffect(() => {
    if (!state) return undefined
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frameId = window.requestAnimationFrame(() => {
      const firstBtn = listRef.current?.querySelector<HTMLButtonElement>('button')
      firstBtn?.focus()
    })
    const onPointerDown = (event: MouseEvent): void => {
      if (ref.current && event.target instanceof Node && !ref.current.contains(event.target)) {
        onClose()
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        setSelectedIndex((idx) => {
          const next = state.candidates.length > 0 ? (idx + 1) % state.candidates.length : 0
          const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button')
          buttons?.[next]?.focus()
          return next
        })
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setSelectedIndex((idx) => {
          const next =
            state.candidates.length > 0
              ? (idx - 1 + state.candidates.length) % state.candidates.length
              : 0
          const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button')
          buttons?.[next]?.focus()
          return next
        })
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.cancelAnimationFrame(frameId)
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [onClose, state])

  if (!state) return null

  const safeIndex = Math.min(selectedIndex, Math.max(0, state.candidates.length - 1))
  const left = Math.max(12, Math.min(state.x, window.innerWidth - 392))
  const top = Math.max(12, Math.min(state.y + 8, window.innerHeight - 280))

  return (
    <dialog
      open
      ref={ref}
      aria-label={t('code_review.symbol.title', { symbol: state.symbol })}
      data-pact-code-review-symbol-popover
      style={{ left, top }}
      className="fixed z-50 m-0 w-96 overflow-hidden rounded-2xl border border-border-strong bg-surface-raised p-0 text-primary shadow-popover"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-caption">
        <span className="truncate font-medium text-primary">
          {t('code_review.symbol.title', { symbol: state.symbol })}
        </span>
        <button
          type="button"
          aria-label={t('common.close')}
          className="grid size-5 cursor-pointer place-items-center rounded text-tertiary hover:bg-row-hover hover:text-primary"
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
      <ul ref={listRef} className="max-h-60 overflow-y-auto p-1.5">
        {state.candidates.map((candidate, index) => (
          <li key={`${candidate.path}:${candidate.line}:${candidate.column}`}>
            <button
              type="button"
              data-pact-symbol-candidate={`${candidate.path}:${candidate.line}`}
              className={`flex w-full cursor-pointer flex-col gap-0.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
                index === safeIndex ? 'bg-accent-soft' : 'hover:bg-row-hover'
              }`}
              onMouseEnter={() => setSelectedIndex(index)}
              onFocus={() => setSelectedIndex(index)}
              onClick={() => {
                onSelect(candidate)
                onClose()
              }}
            >
              <div className="flex items-center gap-1.5 text-caption">
                <FileCode2
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span className="truncate font-mono text-[11.5px] font-medium text-primary">
                  {candidate.path}:{candidate.line}
                </span>
                <span className="ml-auto shrink-0 rounded bg-surface-muted px-1.5 py-0.5 text-[10px] tracking-wide text-tertiary">
                  {t(SYMBOL_KIND_I18N_KEY[candidate.kind])}
                </span>
              </div>
              <span className="truncate pl-5 font-mono text-[11px] text-secondary">
                {candidate.preview}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  )
}
