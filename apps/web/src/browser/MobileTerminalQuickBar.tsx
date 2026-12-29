import { useEffect, useRef, useState } from 'react'

import type { SupportedUiLocale } from '@pact/contracts'

import { createI18n } from '@pact/i18n/renderer'

interface QuickKeyItem {
  readonly label: string
  readonly sequence: string
}

const QUICK_KEYS: readonly QuickKeyItem[] = [
  { label: 'Esc', sequence: '\x1b' },
  { label: 'Tab', sequence: '\t' },
  { label: 'Ctrl+C', sequence: '\x03' },
  { label: 'Ctrl+D', sequence: '\x04' },
  { label: '↑', sequence: '\x1b[A' },
  { label: '↓', sequence: '\x1b[B' },
  { label: '←', sequence: '\x1b[D' },
  { label: '→', sequence: '\x1b[C' },
]

function isTouchOrCompactViewport(): boolean {
  if (typeof window === 'undefined') return false
  const coarse =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
  return coarse || window.innerWidth <= 900
}

function activeXtermTextarea(): HTMLTextAreaElement | null {
  if (typeof document === 'undefined') return null
  const el = document.activeElement
  if (el instanceof HTMLTextAreaElement && el.closest('.xterm')) {
    return el
  }
  return null
}

function dispatchXtermSequence(textarea: HTMLTextAreaElement, sequence: string): void {
  textarea.focus()
  textarea.value = sequence
  textarea.dispatchEvent(
    new InputEvent('input', {
      data: sequence,
      inputType: 'insertText',
      bubbles: true,
    }),
  )
  textarea.value = ''
}

/**
 * Floating mobile / iPad quick-key toolbar displayed when an `.xterm` terminal textarea
 * has focus on a coarse-pointer or narrow viewport. Uses `inputType: 'insertText'` required by
 * `@xterm/xterm` 6.0.0 `_inputEvent()` and retains the active xterm textarea ref across touch taps.
 */
export function MobileTerminalQuickBar(props: { readonly locale: SupportedUiLocale }) {
  const [visible, setVisible] = useState(false)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const lastTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const { t } = createI18n(props.locale)

  useEffect(() => {
    const update = (event?: FocusEvent) => {
      const active = activeXtermTextarea()
      if (active) {
        lastTextareaRef.current = active
        setVisible(isTouchOrCompactViewport())
        return
      }
      if (
        event?.type === 'focusout' &&
        event.relatedTarget instanceof Node &&
        toolbarRef.current?.contains(event.relatedTarget)
      ) {
        return
      }
      lastTextareaRef.current = null
      setVisible(false)
    }
    const onResize = () => {
      setVisible(
        isTouchOrCompactViewport() && Boolean(activeXtermTextarea() ?? lastTextareaRef.current),
      )
    }
    document.addEventListener('focusin', update)
    document.addEventListener('focusout', update)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('focusin', update)
      document.removeEventListener('focusout', update)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  if (!visible) return null

  const sendSequence = (sequence: string) => {
    const textarea = activeXtermTextarea() ?? lastTextareaRef.current
    if (!textarea || !textarea.isConnected) return
    dispatchXtermSequence(textarea, sequence)
  }

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t('web.terminal.quick_keys_aria')}
      className="pact-web-terminal-quickbar"
    >
      {QUICK_KEYS.map((item) => (
        <button
          key={item.label}
          type="button"
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => sendSequence(item.sequence)}
          className="shrink-0 rounded-md border border-[var(--pact-border-strong)] bg-[var(--pact-surface-muted)] px-2.5 py-1.5 text-xs font-medium text-[var(--pact-text-primary)] active:bg-[var(--pact-accent-soft)]"
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}
