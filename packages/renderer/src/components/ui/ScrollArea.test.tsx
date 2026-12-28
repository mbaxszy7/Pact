// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { OverlayScrollbars } from 'overlayscrollbars'
import { useLayoutEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScrollArea, useTextareaScrollbars } from './ScrollArea'

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ScrollArea', () => {
  it('toggles enabled via live options without detaching viewport children and restores OS inline styles on unmount', () => {
    const hostRef = { current: null as HTMLDivElement | null }
    const viewportRef = { current: null as HTMLDivElement | null }
    const view = render(
      <ScrollArea
        enabled={false}
        hostRef={hostRef}
        viewportRef={viewportRef}
        className="p-4"
        style={{ overflowAnchor: 'none' }}
      >
        <iframe title="Sandbox" sandbox="" data-testid="sandbox-frame" />
      </ScrollArea>,
    )

    const host = hostRef.current
    const viewport = viewportRef.current
    const frame = view.getByTestId('sandbox-frame')
    expect(host).not.toBeNull()
    expect(viewport).not.toBeNull()
    const instance = OverlayScrollbars(host!)
    expect(instance).toBeDefined()
    expect(instance?.options().overflow).toEqual({ x: 'hidden', y: 'hidden' })
    expect(instance?.options().scrollbars.visibility).toBe('hidden')

    const removedNodes: Node[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        removedNodes.push(...record.removedNodes)
      }
    })
    observer.observe(view.container, { childList: true, subtree: true })

    view.rerender(
      <ScrollArea
        enabled
        hostRef={hostRef}
        viewportRef={viewportRef}
        className="p-4"
        style={{ overflowAnchor: 'none' }}
      >
        <iframe title="Sandbox" sandbox="" data-testid="sandbox-frame" />
      </ScrollArea>,
    )
    expect(view.getByTestId('sandbox-frame')).toBe(frame)
    expect(OverlayScrollbars(host!)).toBe(instance)
    expect(instance?.options().overflow).toEqual({ x: 'scroll', y: 'scroll' })
    expect(instance?.options().scrollbars.visibility).toBe('auto')

    view.rerender(
      <ScrollArea
        enabled={false}
        hostRef={hostRef}
        viewportRef={viewportRef}
        className="p-4"
        style={{ overflowAnchor: 'none' }}
      >
        <iframe title="Sandbox" sandbox="" data-testid="sandbox-frame" />
      </ScrollArea>,
    )
    observer.disconnect()

    expect(view.getByTestId('sandbox-frame')).toBe(frame)
    expect(OverlayScrollbars(host!)).toBe(instance)
    expect(instance?.options().overflow).toEqual({ x: 'hidden', y: 'hidden' })
    expect(instance?.options().scrollbars.visibility).toBe('hidden')
    expect(removedNodes.some((node) => node === frame || node === viewport)).toBe(false)

    // Simulate OverlayScrollbars inline styles before unmount to assert restoration preserves caller style.
    viewport!.style.setProperty('padding-top', '16px')
    viewport!.style.setProperty('margin-right', '-32px')
    viewport!.style.setProperty('width', 'calc(100% + 32px)')

    view.unmount()

    expect(viewport?.style.getPropertyValue('padding-top')).toBe('')
    expect(viewport?.style.getPropertyValue('margin-right')).toBe('')
    expect(viewport?.style.getPropertyValue('width')).toBe('')
    expect(viewport?.style.getPropertyValue('overflow-anchor')).toBe('none')
  })

  it('exposes the outer host via hostRef so outside-click checks include .os-scrollbar siblings', () => {
    const hostRef = { current: null as HTMLDivElement | null }
    render(
      <ScrollArea hostRef={hostRef} role="menu" inset="compact">
        <button type="button">Action</button>
      </ScrollArea>,
    )

    const host = hostRef.current
    expect(host).not.toBeNull()
    expect(host?.getAttribute('data-overlayscrollbars')).toContain('host')
    const scrollbar = host?.querySelector(':scope > .os-scrollbar-vertical')
    expect(scrollbar).not.toBeNull()
    expect(host?.contains(scrollbar ?? null)).toBe(true)
  })

  it('routes hostProps capture handlers for own scrollbars without misattributing nested scrollbars', () => {
    const events: Array<{ type: string; own: boolean }> = []
    const hostRef = { current: null as HTMLDivElement | null }
    render(
      <ScrollArea
        hostRef={hostRef}
        hostProps={{
          onPointerDownCapture: (event) => {
            const bar =
              event.target instanceof Element ? event.target.closest('.os-scrollbar') : null
            events.push({
              type: 'pointerdown',
              own: bar !== null && bar.parentElement === event.currentTarget,
            })
          },
          onWheelCapture: (event) => {
            const bar =
              event.target instanceof Element ? event.target.closest('.os-scrollbar') : null
            events.push({
              type: 'wheel',
              own: bar !== null && bar.parentElement === event.currentTarget,
            })
          },
        }}
      >
        <ScrollArea data-testid="nested-viewport">
          <div>Nested code block</div>
        </ScrollArea>
      </ScrollArea>,
    )

    const outerBar = hostRef.current?.querySelector(':scope > .os-scrollbar-vertical')
    const nestedBar = hostRef.current
      ?.querySelector('[data-testid="nested-viewport"]')
      ?.parentElement?.querySelector(':scope > .os-scrollbar-vertical')
    expect(outerBar).not.toBeNull()
    expect(nestedBar).not.toBeNull()

    fireEvent.pointerDown(outerBar!)
    fireEvent.wheel(outerBar!, { deltaY: -120 })
    fireEvent.pointerDown(nestedBar!)

    expect(events).toEqual([
      { type: 'pointerdown', own: true },
      { type: 'wheel', own: true },
      { type: 'pointerdown', own: false },
    ])
  })

  it('initializes synchronously in useLayoutEffect before parent layout effects and preserves textarea focus/selection', () => {
    let initializedBeforeParentLayout = false

    function TextareaHarness(): React.JSX.Element {
      const hostRef = useRef<HTMLDivElement>(null)
      const textareaRef = useRef<HTMLTextAreaElement>(null)
      useTextareaScrollbars({ hostRef, textareaRef, axis: 'both', contentKey: 'v1' })

      useLayoutEffect(() => {
        const textarea = textareaRef.current
        if (!textarea) return
        initializedBeforeParentLayout =
          hostRef.current?.hasAttribute('data-overlayscrollbars') ?? false
        textarea.focus()
        textarea.setSelectionRange(2, 6)
        textarea.scrollTop = 48
      }, [])

      return (
        <div ref={hostRef}>
          <textarea
            ref={textareaRef}
            aria-label="Plain source"
            defaultValue="0123456789"
            readOnly
          />
        </div>
      )
    }

    render(<TextareaHarness />)
    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Plain source' })

    expect(initializedBeforeParentLayout).toBe(true)
    expect(document.activeElement).toBe(textarea)
    expect(textarea.selectionStart).toBe(2)
    expect(textarea.selectionEnd).toBe(6)
    expect(textarea.scrollTop).toBe(48)
  })
})
