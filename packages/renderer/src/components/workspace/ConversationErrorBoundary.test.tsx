// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Component, type ReactNode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AppRootErrorBoundary,
  ConversationErrorBoundary,
  createSanitizedRootErrorOptions,
  PanelErrorBoundary,
} from './ConversationErrorBoundary'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function ConversationRow({ failed }: { failed: boolean }): React.JSX.Element {
  if (failed) throw new Error('Private Message body must not enter recovery UI')
  return <p>Stored answer</p>
}

function Workspace({ failed }: { failed: boolean }): React.JSX.Element {
  const [draft, setDraft] = useState('Unsent draft')
  return (
    <>
      <nav aria-label="Projects">Project navigation</nav>
      <input
        aria-label="Composer"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <ConversationErrorBoundary>
        <ConversationRow failed={failed} />
      </ConversationErrorBoundary>
    </>
  )
}

describe('Conversation render recovery', () => {
  it('keeps App-owned draft/navigation and remounts only the failed view', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { rerender } = render(<Workspace failed={false} />)
    const composer = screen.getByRole('textbox', { name: 'Composer' })
    if (!(composer instanceof HTMLInputElement)) throw new Error('Composer fixture is missing')
    fireEvent.change(composer, {
      target: { value: 'Draft kept through the fault' },
    })

    rerender(<Workspace failed={true} />)
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t display this conversation')
    expect(screen.queryByText('Private Message body must not enter recovery UI')).toBeNull()
    expect(screen.getByRole('navigation', { name: 'Projects' })).not.toBeNull()
    expect(composer.value).toBe('Draft kept through the fault')

    rerender(<Workspace failed={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.getByText('Stored answer')).not.toBeNull()
    expect(composer.value).toBe('Draft kept through the fault')
  })

  it('stops local retries after three failures inside one minute', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    render(
      <ConversationErrorBoundary>
        <ConversationRow failed />
      </ConversationErrorBoundary>,
    )

    now += 1_000
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    now += 1_000
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Reload app' })).not.toBeNull()
    expect(screen.getByText('Reloading may discard unsent text.')).not.toBeNull()
  })

  it('does not count failures older than the one-minute window', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    render(
      <ConversationErrorBoundary>
        <ConversationRow failed />
      </ConversationErrorBoundary>,
    )

    now += 61_000
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    now += 61_000
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(screen.getByRole('button', { name: 'Try again' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reload app' })).toBeNull()
  })

  it('PanelErrorBoundary isolates panel failures, locks after 3 retries, resets failure budget on resetKey change without remounting healthy children', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const onClosePanel = vi.fn<() => void>()
    let mountCount = 0

    function TrackedPane({ shouldThrow }: { shouldThrow: boolean }): React.JSX.Element {
      useEffect(() => {
        mountCount += 1
      }, [])
      if (shouldThrow) throw new Error('Private panel body must not leak')
      return <div data-testid="healthy-pane">Healthy panel body</div>
    }

    // 1. Healthy child survives resetKey changes without remounting, while clearing prior failures.
    const { rerender } = render(
      <PanelErrorBoundary resetKey="s1:open:spec-a" onClosePanel={onClosePanel}>
        <TrackedPane shouldThrow={false} />
      </PanelErrorBoundary>,
    )
    expect(mountCount).toBe(1)

    // Crash twice (1 under the 3-failure lock threshold) and recover via retry
    rerender(
      <PanelErrorBoundary resetKey="s1:open:spec-a" onClosePanel={onClosePanel}>
        <TrackedPane shouldThrow={true} />
      </PanelErrorBoundary>,
    )
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t display this panel')
    expect(screen.queryByText('Private panel body must not leak')).toBeNull()
    now += 1_000
    rerender(
      <PanelErrorBoundary resetKey="s1:open:spec-a" onClosePanel={onClosePanel}>
        <TrackedPane shouldThrow={true} />
      </PanelErrorBoundary>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    // Now healthy after 2 recent failures
    now += 1_000
    rerender(
      <PanelErrorBoundary resetKey="s1:open:spec-a" onClosePanel={onClosePanel}>
        <TrackedPane shouldThrow={false} />
      </PanelErrorBoundary>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.getByTestId('healthy-pane')).not.toBeNull()
    const mountsBeforeKeyChange = mountCount

    // Switch resetKey while healthy: MUST NOT remount the healthy child AND MUST clear recentFailures!
    rerender(
      <PanelErrorBoundary resetKey="s1:open:spec-b" onClosePanel={onClosePanel}>
        <TrackedPane shouldThrow={false} />
      </PanelErrorBoundary>,
    )
    expect(mountCount).toBe(mountsBeforeKeyChange)

    // A single crash on the new context must remain retryable (not immediately locked!).
    now += 1_000
    rerender(
      <PanelErrorBoundary resetKey="s1:open:spec-b" onClosePanel={onClosePanel}>
        <TrackedPane shouldThrow={true} />
      </PanelErrorBoundary>,
    )
    expect(screen.getByRole('button', { name: 'Try again' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Close panel' })).not.toBeNull()

    // Two more crashes inside 1 minute lock the panel and expose Close panel.
    now += 1_000
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    now += 1_000
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
    expect(onClosePanel).toHaveBeenCalledTimes(1)
  })

  it('AppRootErrorBoundary renders root fallback and createSanitizedRootErrorOptions suppresses raw React 19 console.error leaks', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reportRendererFault = vi.fn<() => void>()
    vi.stubGlobal('pact', { reportRendererFault })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container, createSanitizedRootErrorOptions())
    try {
      act(() => {
        root.render(
          <AppRootErrorBoundary>
            <ConversationRow failed />
          </AppRootErrorBoundary>,
        )
      })
      expect(container.textContent).toContain('Couldn’t display this window')
      expect(container.textContent).not.toContain('Private Message body must not enter recovery UI')
      expect(container.querySelector('[data-pact-root-recovery]')).not.toBeNull()
      // React 19 defaultOnCaughtError MUST be suppressed; sanitized 'view' fault reported exactly once.
      expect(consoleSpy).not.toHaveBeenCalled()
      expect(reportRendererFault).toHaveBeenCalledTimes(1)
      expect(reportRendererFault).toHaveBeenCalledWith('view')

      // Nested non-ViewErrorBoundary (e.g. CodeViewerBoundary / SkillViewerBoundary) still reports
      // sanitized 'view' via createSanitizedRootErrorOptions().onCaughtError without console.error.
      class LocalViewerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
        override state = { failed: false }
        static getDerivedStateFromError(): { failed: boolean } {
          return { failed: true }
        }
        override render(): ReactNode {
          return this.state.failed ? (
            <div data-testid="local-fallback">Fallback</div>
          ) : (
            this.props.children
          )
        }
      }
      reportRendererFault.mockClear()
      act(() => {
        root.render(
          <LocalViewerBoundary>
            <ConversationRow failed />
          </LocalViewerBoundary>,
        )
      })
      expect(container.querySelector('[data-testid="local-fallback"]')).not.toBeNull()
      expect(reportRendererFault).toHaveBeenCalledTimes(1)
      expect(reportRendererFault).toHaveBeenCalledWith('view')
      expect(consoleSpy).not.toHaveBeenCalled()

      // Direct uncaught callback reports sanitized 'error' without touching console.error.
      const opts = createSanitizedRootErrorOptions()
      opts.onUncaughtError?.(new Error('Raw secret uncaught text'), {})
      expect(reportRendererFault).toHaveBeenCalledWith('error')
      expect(consoleSpy).not.toHaveBeenCalled()
    } finally {
      act(() => {
        root.unmount()
      })
      container.remove()
      vi.unstubAllGlobals()
    }
  })
})
