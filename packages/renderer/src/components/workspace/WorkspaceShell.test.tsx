// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { WorkspaceShell } from './WorkspaceShell'

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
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
  vi.unstubAllGlobals()
})

function Owner({
  host,
  mounted,
  disposed,
}: {
  host: HTMLElement | null
  mounted: () => void
  disposed: () => void
}) {
  const [draft, setDraft] = useState('')
  useEffect(() => {
    mounted()
    return disposed
  }, [mounted, disposed])
  return (
    <>
      <p>Conversation owner</p>
      {host
        ? createPortal(
            <label>
              Plan comment
              <input value={draft} onChange={(event) => setDraft(event.target.value)} />
            </label>,
            host,
          )
        : null}
    </>
  )
}
function Fixture({
  expanded,
  mounted,
  disposed,
}: {
  expanded: boolean
  mounted: () => void
  disposed: () => void
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  return (
    <WorkspaceShell
      navigation={<p>Sessions</p>}
      workspace={<Owner host={host} mounted={mounted} disposed={disposed} />}
      contextPanel={<div ref={setHost} />}
      contextPanelOpen
      contextPanelExpanded={expanded}
      contextPanelWidthLimited={false}
    />
  )
}

it.each([1440, 1000, 800])(
  'keeps the workspace portal owner and document mounted through expand and restore at %i px',
  (width) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width: 699px')
        ? width < 700
        : width >= (query.includes('1100') ? 1100 : 860),
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    }))
    vi.stubGlobal('scrollTo', vi.fn<() => void>())
    const mounted = vi.fn<() => void>()
    const disposed = vi.fn<() => void>()
    const view = render(<Fixture expanded={false} mounted={mounted} disposed={disposed} />)
    const editor = screen.getByRole<HTMLInputElement>('textbox', { name: 'Plan comment' })
    fireEvent.change(editor, { target: { value: 'Unsaved comment' } })
    for (const expanded of [true, false, true, false]) {
      act(() =>
        view.rerender(<Fixture expanded={expanded} mounted={mounted} disposed={disposed} />),
      )
      expect(screen.getByRole('textbox', { name: 'Plan comment' })).toBe(editor)
      expect(editor.value).toBe('Unsaved comment')
      expect(mounted).toHaveBeenCalledOnce()
      expect(disposed).not.toHaveBeenCalled()
      const center = view.container.querySelector('#workspace-center')!
      expect(center.getAttribute('aria-hidden')).toBe(String(expanded))
      expect(center.hasAttribute('inert')).toBe(expanded)
      const surface =
        width >= 1100
          ? screen.getByRole('separator', { name: 'Resize context panel' })
          : screen.getByRole('dialog', { name: 'Context panel' })
      expect(surface.getAttribute(width >= 1100 ? 'data-open' : 'data-expanded')).toBe(
        String(width >= 1100 ? !expanded : expanded),
      )
    }
    view.unmount()
    expect(disposed).toHaveBeenCalledOnce()
  },
)

function stubViewportWidth(width: number): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 699px')
      ? width < 700
      : width >= (query.includes('1100') ? 1100 : 860),
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
}

it('renders mobile slide-over drawer strictly below 700px while preserving desktop split-pane at 720px', () => {
  // 720px (Pact Desktop MIN_WINDOW_WIDTH) stays 'narrow' split-pane, NOT mobile drawer.
  stubViewportWidth(720)
  const desktopView = render(<WorkspaceShell navigation={<p>Sidebar</p>} workspace={<p>Chat</p>} />)
  expect(
    desktopView.container
      .querySelector('[data-workspace-shell]')
      ?.getAttribute('data-workspace-viewport'),
  ).toBe('narrow')
  expect(desktopView.container.querySelector('.workspace-nav-drawer')).toBeNull()
  desktopView.unmount()

  // 390px enters 'mobile' slide-over drawer with initial open, Escape/backdrop close, and auto-close.
  stubViewportWidth(390)
  const mobileView = render(
    <WorkspaceShell
      navigation={<p>Mobile Sidebar</p>}
      workspace={<p>Mobile Chat</p>}
      mobileAutoCloseNavKey="sess-1"
      mobileShouldInitialOpenNav
    />,
  )
  const shell = mobileView.container.querySelector('[data-workspace-shell]')!
  expect(shell.getAttribute('data-workspace-viewport')).toBe('mobile')
  expect(shell.getAttribute('data-nav-open')).toBe('true')
  const drawer = mobileView.container.querySelector('.workspace-nav-drawer')!
  expect(drawer.getAttribute('data-open')).toBe('true')

  // Escape closes drawer and restores focus to navigation toggle button.
  fireEvent.keyDown(drawer, { key: 'Escape' })
  expect(shell.getAttribute('data-nav-open')).toBe('false')
  expect(document.querySelector('dialog[open]')).toBeNull()
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: /Show navigation|navigation/iu }),
  )

  // Toggle open, then backdrop click closes drawer.
  fireEvent.click(screen.getByRole('button', { name: /Show navigation|navigation/iu }))
  expect(shell.getAttribute('data-nav-open')).toBe('true')
  expect(document.querySelector('dialog[open][aria-modal="true"]')).toBe(drawer)
  const overlay = mobileView.container.querySelector('.workspace-nav-overlay')!
  fireEvent.click(overlay)
  expect(shell.getAttribute('data-nav-open')).toBe('false')
  expect(document.querySelector('dialog[open]')).toBeNull()

  // Toggle open, then changing mobileAutoCloseNavKey auto-closes drawer.
  fireEvent.click(screen.getByRole('button', { name: /Show navigation|navigation/iu }))
  expect(shell.getAttribute('data-nav-open')).toBe('true')
  mobileView.rerender(
    <WorkspaceShell
      navigation={<p>Mobile Sidebar</p>}
      workspace={<p>Mobile Chat</p>}
      mobileAutoCloseNavKey="sess-2"
      mobileShouldInitialOpenNav={false}
    />,
  )
  expect(shell.getAttribute('data-nav-open')).toBe('false')
})

it('enforces mobile drawer modal isolation, mutual exclusion with ContextInspector, focus trap, and viewport exit reset', () => {
  let currentWidth = 390
  const mediaListeners = new Set<() => void>()
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query.includes('max-width: 699px')
        ? currentWidth < 700
        : currentWidth >= (query.includes('1100') ? 1100 : 860)
    },
    addEventListener: (_type: string, fn: () => void) => mediaListeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => mediaListeners.delete(fn),
  }))

  const onContextOpenChange = vi.fn<(open: boolean) => void>()
  function MobileHarness({ contextOpen }: { contextOpen: boolean }) {
    return (
      <WorkspaceShell
        navigation={
          <div>
            <button type="button">First nav item</button>
            <input
              aria-label="Inline rename"
              onKeyDown={(event) => {
                if (event.key === 'Escape') event.preventDefault()
              }}
            />
            <dialog open aria-label="Nested confirm">
              <button type="button">Keep open</button>
            </dialog>
            <button type="button">Last nav item</button>
          </div>
        }
        workspace={<p>Chat</p>}
        contextPanel={<p>Inspector</p>}
        contextPanelOpen={contextOpen}
        onContextPanelOpenChange={onContextOpenChange}
        mobileShouldInitialOpenNav={false}
      />
    )
  }

  const view = render(<MobileHarness contextOpen={false} />)
  const shell = view.container.querySelector('[data-workspace-shell]')!
  const navToggle = screen.getByRole('button', { name: /Show navigation|navigation/iu })

  // Opening drawer while closed, then opening ContextInspector closes drawer and yields dialog[open].
  fireEvent.click(navToggle)
  expect(shell.getAttribute('data-nav-open')).toBe('true')
  view.rerender(<MobileHarness contextOpen />)
  expect(shell.getAttribute('data-nav-open')).toBe('false')
  const activeDialog = document.querySelector('dialog[open][aria-modal="true"]')
  expect(activeDialog?.classList.contains('workspace-context-dialog')).toBe(true)

  // Clicking nav toggle while ContextInspector is open requests closing context and opens drawer.
  fireEvent.click(navToggle)
  expect(onContextOpenChange).toHaveBeenCalledWith(false)
  view.rerender(<MobileHarness contextOpen={false} />)
  expect(shell.getAttribute('data-nav-open')).toBe('true')

  // Child React onKeyDown Escape and nested <dialog> Escape do NOT close the drawer.
  const renameInput = screen.getByLabelText('Inline rename')
  fireEvent.keyDown(renameInput, { key: 'Escape' })
  expect(shell.getAttribute('data-nav-open')).toBe('true')
  const nestedButton = screen.getByRole('button', { name: 'Keep open' })
  fireEvent.keyDown(nestedButton, { key: 'Escape' })
  expect(shell.getAttribute('data-nav-open')).toBe('true')

  // Tab / Shift+Tab wraps focus inside the drawer (stub non-empty layout rects for JSDOM visibility check).
  const rect: DOMRect = {
    x: 0,
    y: 0,
    width: 100,
    height: 32,
    top: 0,
    right: 100,
    bottom: 32,
    left: 0,
    toJSON: () => ({}),
  }
  const rectList: DOMRectList = Object.assign([rect], {
    item: (index: number) => (index === 0 ? rect : null),
  })
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue(rectList)
  try {
    const firstBtn = screen.getByRole('button', { name: 'First nav item' })
    const lastBtn = screen.getByRole('button', { name: 'Last nav item' })
    lastBtn.focus()
    fireEvent.keyDown(lastBtn, { key: 'Tab' })
    expect(document.activeElement).toBe(firstBtn)
    fireEvent.keyDown(firstBtn, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(lastBtn)
  } finally {
    rectSpy.mockRestore()
  }

  // Resizing mobile -> desktop -> mobile resets drawer to closed.
  act(() => {
    currentWidth = 800
    for (const fn of mediaListeners) fn()
  })
  expect(shell.getAttribute('data-workspace-viewport')).toBe('narrow')
  act(() => {
    currentWidth = 390
    for (const fn of mediaListeners) fn()
  })
  expect(shell.getAttribute('data-workspace-viewport')).toBe('mobile')
  expect(shell.getAttribute('data-nav-open')).toBe('false')
  expect(document.querySelector('.workspace-nav-drawer[open]')).toBeNull()
})
