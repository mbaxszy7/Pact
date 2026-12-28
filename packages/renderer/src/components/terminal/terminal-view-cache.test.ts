// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TerminalSummary } from '@pact/contracts'

const xtermMocks = vi.hoisted(() => ({
  openStates: [] as Array<{ isConnected: boolean; parentMatchesSlot: boolean }>,
  activeSlot: null as HTMLDivElement | null,
}))

vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit(): void {}
  },
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols: number
    rows: number
    options: Record<string, unknown>
    element: HTMLElement | undefined
    parser = {
      registerCsiHandler: () => ({ dispose() {} }),
    }

    constructor(opts: { cols?: number; rows?: number } & Record<string, unknown>) {
      this.cols = opts.cols ?? 80
      this.rows = opts.rows ?? 24
      this.options = { ...opts }
    }

    loadAddon(): void {}
    attachCustomKeyEventHandler(): void {}
    open(parent: HTMLElement): void {
      xtermMocks.openStates.push({
        isConnected: parent.isConnected,
        parentMatchesSlot: xtermMocks.activeSlot !== null && xtermMocks.activeSlot.contains(parent),
      })
      const el = document.createElement('div')
      el.className = 'xterm'
      parent.appendChild(el)
      this.element = el
    }
    onData(): { dispose(): void } {
      return { dispose() {} }
    }
    write(_data: string, cb?: () => void): void {
      cb?.()
    }
    reset(): void {}
    resize(cols: number, rows: number): void {
      this.cols = cols
      this.rows = rows
    }
    refresh(): void {}
    focus(): void {}
    select(): void {}
    clearSelection(): void {}
    hasSelection(): boolean {
      return false
    }
    getSelection(): string {
      return ''
    }
    clear(): void {}
    paste(): void {}
    dispose(): void {}
  },
}))

import {
  attachTerminalViewToSlot,
  disposeAllTerminalViews,
  readComputedXtermMinimumContrastRatio,
  readComputedXtermTheme,
  updateCachedTerminalSummary,
  XTERM_DARK_MIN_CONTRAST,
  XTERM_LIGHT_MIN_CONTRAST,
} from './terminal-view-cache'

function makeSummary(overrides: Partial<TerminalSummary> = {}): TerminalSummary {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    projectId: overrides.projectId ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    index: overrides.index ?? 1,
    title: overrides.title ?? 'Terminal 1',
    defaultTitleIndex: 1,
    shell: 'zsh',
    cwd: '/repo',
    state: overrides.state ?? 'running',
    hasActiveChild: false,
    childCount: 0,
    foregroundCommand: null,
    exitCode: null,
    exitSignal: null,
    cols: 80,
    rows: 24,
    seq: 0,
    inputEpoch: 1,
    inputModes: { bracketedPaste: false, applicationCursor: false },
    ...overrides,
  }
}

describe('terminal-view-cache light/dark contrast theme', () => {
  afterEach(() => {
    disposeAllTerminalViews()
    xtermMocks.openStates.length = 0
    xtermMocks.activeSlot = null
    document.body.innerHTML = ''
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.style.removeProperty('--pact-code-foreground')
  })

  it('uses dark legible ANSI white/brightWhite, explicit selectionForeground, and 4.5 min contrast in light mode', () => {
    document.documentElement.setAttribute('data-theme', 'light')
    document.documentElement.style.setProperty('--pact-code-foreground', '#101b29')

    const theme = readComputedXtermTheme()
    expect(readComputedXtermMinimumContrastRatio()).toBe(XTERM_LIGHT_MIN_CONTRAST)
    expect(XTERM_LIGHT_MIN_CONTRAST).toBe(4.5)
    expect(theme.white).toBe('#475569')
    expect(theme.brightWhite).toBe('#1e293b')
    expect(theme.selectionForeground).toBe('#101b29')
  })

  it('preserves dark terminal palette and 3.0 min contrast in dark mode', () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    document.documentElement.style.setProperty('--pact-code-foreground', '#edf5fc')

    const theme = readComputedXtermTheme()
    expect(readComputedXtermMinimumContrastRatio()).toBe(XTERM_DARK_MIN_CONTRAST)
    expect(XTERM_DARK_MIN_CONTRAST).toBe(3)
    expect(theme.white).toBe('#e2e8f0')
    expect(theme.brightWhite).toBe('#ffffff')
    expect(theme.selectionForeground).toBeUndefined()
  })

  it('mounts hostElement into the connected DOM slot BEFORE term.open() and self-heals sync on starting -> running', async () => {
    const startingSummary = makeSummary({ state: 'starting' })
    const runningSummary = makeSummary({ state: 'running' })
    let snapshotAttempts = 0
    const subscribeTerminal = vi.fn<
      () => Promise<{ ok: true; value: { subscribed: true; terminal: TerminalSummary } }>
    >(async () => ({
      ok: true as const,
      value: { subscribed: true as const, terminal: startingSummary },
    }))
    const readTerminalSnapshot = vi.fn<
      () => Promise<
        | { ok: false; error: { code: 'CONTEXT_UNAVAILABLE'; message: string } }
        | {
            ok: true
            value: {
              kind: 'delta'
              fromSeq: number
              toSeq: number
              chunks: never[]
              terminal: TerminalSummary
            }
          }
      >
    >(async () => {
      snapshotAttempts += 1
      if (snapshotAttempts === 1) {
        return {
          ok: false as const,
          error: { code: 'CONTEXT_UNAVAILABLE' as const, message: 'Not ready yet' },
        }
      }
      return {
        ok: true as const,
        value: {
          kind: 'delta' as const,
          fromSeq: 0,
          toSeq: 0,
          chunks: [],
          terminal: runningSummary,
        },
      }
    })
    Reflect.set(window, 'pact', {
      onTerminalOutput: () => () => undefined,
      subscribeTerminal,
      unsubscribeTerminal: vi.fn<() => Promise<{ ok: true; value: { unsubscribed: true } }>>(
        async () => ({
          ok: true as const,
          value: { unsubscribed: true },
        }),
      ),
      readTerminalSnapshot,
      ackTerminalOutput: vi.fn<() => Promise<{ ok: true; value: { acknowledged: true } }>>(
        async () => ({ ok: true as const, value: { acknowledged: true } }),
      ),
      resizeTerminal: vi.fn<() => Promise<{ ok: true; value: { resized: true } }>>(async () => ({
        ok: true as const,
        value: { resized: true },
      })),
    })

    const slot = document.createElement('div')
    document.body.appendChild(slot)
    xtermMocks.activeSlot = slot

    const onInputReady = vi.fn<() => void>()
    const onInputError = vi.fn<(notice: unknown) => void>()
    attachTerminalViewToSlot(startingSummary, slot, 'win32', { onInputReady, onInputError })

    await vi.waitFor(() => {
      expect(xtermMocks.openStates).toHaveLength(1)
      expect(readTerminalSnapshot).toHaveBeenCalledTimes(1)
    })

    // R06: hostElement MUST already be connected inside slot before term.open() runs.
    expect(xtermMocks.openStates[0]).toEqual({ isConnected: true, parentMatchesSlot: true })
    expect(onInputReady).not.toHaveBeenCalled()

    // R05: transitioning from starting -> running must automatically retry snapshot sync and fire onInputReady.
    updateCachedTerminalSummary(runningSummary)
    await vi.waitFor(() => {
      expect(readTerminalSnapshot).toHaveBeenCalledTimes(2)
      expect(onInputReady).toHaveBeenCalledTimes(1)
    })
  })
})
