// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_KEYBINDINGS_SETTINGS,
  type AppearanceSettings,
  type DesktopBridge,
  type KeybindingsSettings,
  type KeybindingsSettingsUpdate,
} from '@pact/contracts'

import type { AppearanceSettingsFlow } from '../useAppearanceSettings'

import { parseSandboxShortcutMessage } from '../../components/conversation/rich-media/html-sandbox'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { KEYBINDING_DEFINITIONS, type KeybindingPlatform } from './catalog'
import { findConflictingKeybinding, KeybindingsEngine } from './engine'
import { KeybindingsProvider, useKeybinding, useShortcutLabel } from './KeybindingsProvider'
import { useAppGlobalKeybindings } from './useAppGlobalKeybindings'
import { useComposerKeybindings } from './useComposerKeybindings'

afterEach(() => {
  cleanup()
  if ('pact' in window) {
    Reflect.deleteProperty(window, 'pact')
  }
})

function keyEvent(
  key: string,
  init: KeyboardEventInit & { keyCode?: number; altGraph?: boolean } = {},
): KeyboardEvent {
  const { keyCode, altGraph, ...rest } = init
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...rest,
  })
  if (keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: keyCode })
  }
  if (altGraph) {
    Object.defineProperty(event, 'getModifierState', {
      value: (mod: string) => mod === 'AltGraph',
    })
  }
  return event
}

describe('Keybindings catalog & engine R01–R12 invariants', () => {
  it('ships zero scope-overlapping default shortcut conflicts across mac, windows, and linux', () => {
    const platforms: readonly KeybindingPlatform[] = ['mac', 'windows', 'linux']
    for (const platform of platforms) {
      for (const def of KEYBINDING_DEFINITIONS) {
        const chord = def.defaultBindings[platform]
        if (!chord) continue
        const conflict = findConflictingKeybinding(
          def.id,
          chord,
          DEFAULT_KEYBINDINGS_SETTINGS,
          platform,
          false,
        )
        expect(
          conflict,
          `Unexpected default conflict on ${platform} for ${def.id} (${chord})`,
        ).toBeNull()
      }
    }
    // Quick verification script never runs automatically by default.
    const runScriptDef = KEYBINDING_DEFINITIONS.find(
      (def) => def.id === 'terminal.runPrimaryScript',
    )
    expect(runScriptDef?.defaultBindings).toEqual({ mac: null, windows: null, linux: null })
  })

  it('R01: routes Mod+W to active preview or macOS terminal tab close only without window close', () => {
    const engine = new KeybindingsEngine('mac', DEFAULT_KEYBINDINGS_SETTINGS)
    const detach = engine.attach(window)
    const closePreview = vi.fn<() => void>()
    const closeTerminalTab = vi.fn<() => void>()
    try {
      const unregPreview = engine.register('preview.closeTab', closePreview)
      const unregTerm = engine.register('terminal.close', closeTerminalTab, { enabled: false })

      const ev1 = keyEvent('w', { code: 'KeyW', metaKey: true })
      window.dispatchEvent(ev1)
      expect(ev1.defaultPrevented).toBe(true)
      expect(closePreview).toHaveBeenCalledTimes(1)
      expect(closeTerminalTab).toHaveBeenCalledTimes(0)

      // When terminal scope is focused and enabled, terminal.close wins over preview.closeTab.
      unregTerm()
      const termContainer = document.createElement('div')
      termContainer.className = 'xterm'
      termContainer.setAttribute('data-pact-terminal-panel', 'true')
      const xtermInput = document.createElement('textarea')
      xtermInput.className = 'xterm-helper-textarea'
      termContainer.appendChild(xtermInput)
      document.body.appendChild(termContainer)
      xtermInput.focus()

      const unregTermActive = engine.register('terminal.close', closeTerminalTab, {
        scopeRef: { current: termContainer },
      })
      const ev2 = keyEvent('w', { code: 'KeyW', metaKey: true })
      xtermInput.dispatchEvent(ev2)
      expect(closeTerminalTab).toHaveBeenCalledTimes(1)
      expect(closePreview).toHaveBeenCalledTimes(1)

      unregTermActive()
      unregPreview()
      termContainer.remove()
    } finally {
      detach()
    }
  })

  it('R02: separates Mod+Shift+Enter (composer.steerQueued) from Mod+Enter submit', () => {
    const onSteer = vi.fn<() => void>()
    const onStop = vi.fn<() => void>()

    function Harness(): React.JSX.Element {
      const rootRef = useRef<HTMLDivElement>(null)
      useComposerKeybindings({
        visible: true,
        isSideChat: false,
        composerDisabled: false,
        inputTakeover: false,
        nativePresentationSuspended: false,
        isDraftEmpty: false,
        showStop: true,
        stopping: false,
        agentActionsEnabled: true,
        canSteerQueued: true,
        canRecallQueued: false,
        rootRef,
        onFocusComposer: () => undefined,
        onRequestStop: onStop,
        onSteerQueued: onSteer,
      })
      return (
        <div ref={rootRef} data-pact-composer-editor="">
          <textarea aria-label="Composer" />
        </div>
      )
    }

    render(
      <LocaleProvider>
        <KeybindingsProvider platform="darwin">
          <Harness />
        </KeybindingsProvider>
      </LocaleProvider>,
    )

    const textarea = screen.getByLabelText('Composer')
    textarea.focus()

    // Mod+Enter is NOT intercepted by composer.steerQueued (left cleanly to Composer submit).
    const submitEv = keyEvent('Enter', { code: 'Enter', metaKey: true })
    textarea.dispatchEvent(submitEv)
    expect(onSteer).toHaveBeenCalledTimes(0)
    expect(submitEv.defaultPrevented).toBe(false)

    // Mod+Shift+Enter triggers composer.steerQueued and prevents default newline/submit.
    const steerEv = keyEvent('Enter', { code: 'Enter', metaKey: true, shiftKey: true })
    textarea.dispatchEvent(steerEv)
    expect(onSteer).toHaveBeenCalledTimes(1)
    expect(steerEv.defaultPrevented).toBe(true)
  })

  it('R03 & R08: suppresses dispatch during IME composition / keyCode 229 / Dead / AltGraph and suppresses repeat on non-repeatable actions', () => {
    const engine = new KeybindingsEngine('windows', DEFAULT_KEYBINDINGS_SETTINGS)
    const detach = engine.attach(window)
    const onNewSession = vi.fn<() => void>()
    const onNextHunk = vi.fn<() => void>()
    try {
      engine.register('session.new', onNewSession)
      engine.register('diff.nextHunk', onNextHunk)

      window.dispatchEvent(keyEvent('n', { code: 'KeyN', ctrlKey: true, isComposing: true }))
      window.dispatchEvent(keyEvent('n', { code: 'KeyN', ctrlKey: true, keyCode: 229 }))
      window.dispatchEvent(keyEvent('Dead', { code: 'KeyN', ctrlKey: true }))
      window.dispatchEvent(
        keyEvent('n', { code: 'KeyN', ctrlKey: true, altKey: true, altGraph: true }),
      )
      expect(onNewSession).toHaveBeenCalledTimes(0)

      // Non-repeatable action ignores event.repeat === true, fires once on non-repeat.
      window.dispatchEvent(keyEvent('n', { code: 'KeyN', ctrlKey: true, repeat: true }))
      expect(onNewSession).toHaveBeenCalledTimes(0)
      window.dispatchEvent(keyEvent('n', { code: 'KeyN', ctrlKey: true, repeat: false }))
      expect(onNewSession).toHaveBeenCalledTimes(1)

      // Repeatable action (diff.nextHunk -> F7) fires on event.repeat === true.
      window.dispatchEvent(keyEvent('F7', { code: 'F7', repeat: true }))
      expect(onNextHunk).toHaveBeenCalledTimes(1)
    } finally {
      detach()
    }
  })

  it('R04: arbitrates xterm PTY vs Pact shortcuts across pact-first and terminal-first policies', () => {
    const engine = new KeybindingsEngine('mac', DEFAULT_KEYBINDINGS_SETTINGS)
    const onSearch = vi.fn<() => void>()
    const onClearTerminal = vi.fn<() => void>()
    const onToggleTerminal = vi.fn<() => void>()
    const onOpenShortcuts = vi.fn<() => void>()

    const termContainer = document.createElement('div')
    termContainer.className = 'xterm'
    termContainer.setAttribute('data-pact-terminal-panel', 'true')
    const xtermInput = document.createElement('textarea')
    xtermInput.className = 'xterm-helper-textarea'
    termContainer.appendChild(xtermInput)
    document.body.appendChild(termContainer)
    xtermInput.focus()

    try {
      engine.register('search.toggle', onSearch)
      engine.register('terminal.clear', onClearTerminal, { scopeRef: { current: termContainer } })
      engine.register('terminal.toggle', onToggleTerminal)
      engine.register('app.openShortcuts', onOpenShortcuts)

      // Bare Unix Ctrl+A..Z (including Ctrl+B tmux, Ctrl+K kill-line, Ctrl+N next-history, Ctrl+C/D/L/R/W) ALWAYS pass through to PTY ('pty') even on Windows/Linux where Mod === Ctrl.
      const winEngine = new KeybindingsEngine('windows', DEFAULT_KEYBINDINGS_SETTINGS)
      winEngine.register('navigation.toggleSidebar', () => undefined)
      winEngine.register('search.toggle', () => undefined)
      winEngine.register('session.new', () => undefined)
      for (const letter of ['a', 'b', 'c', 'd', 'k', 'l', 'n', 'r', 'w', 'z']) {
        const ctrlEv = keyEvent(letter, {
          code: `Key${letter.toUpperCase()}`,
          ctrlKey: true,
        })
        Object.defineProperty(ctrlEv, 'target', { value: xtermInput })
        expect(engine.decideXtermKeyEvent(ctrlEv)).toBe('pty')
        expect(winEngine.decideXtermKeyEvent(ctrlEv)).toBe('pty')
      }

      // Under pact-first on macOS, Cmd+K in terminal is intercepted by Pact rather than sent to PTY.
      const cmdKEv = keyEvent('k', { code: 'KeyK', metaKey: true })
      Object.defineProperty(cmdKEv, 'target', { value: xtermInput })
      expect(engine.decideXtermKeyEvent(cmdKEv)).not.toBe('pty')

      // Under terminal-first:
      // - Cmd+K resolves to terminal.clear ('clear') when bound on macOS,
      // - Workspace-only shortcuts like Cmd+B pass through to PTY ('pty'),
      // - Escape hatches terminal.toggle (Ctrl+`) and app.openShortcuts (Cmd+/) still intercept!
      engine.configure(
        {
          ...DEFAULT_KEYBINDINGS_SETTINGS,
          terminalShortcutPolicy: 'terminal-first',
        },
        'mac',
      )
      expect(engine.decideXtermKeyEvent(cmdKEv)).toBe('clear')

      const onSidebarInTerm = vi.fn<() => void>()
      engine.register('navigation.toggleSidebar', onSidebarInTerm)
      const cmdBEv = keyEvent('b', { code: 'KeyB', metaKey: true })
      Object.defineProperty(cmdBEv, 'target', { value: xtermInput })
      expect(engine.decideXtermKeyEvent(cmdBEv)).toBe('pty')

      const toggleEv = keyEvent('`', { code: 'Backquote', ctrlKey: true })
      Object.defineProperty(toggleEv, 'target', { value: xtermInput })
      expect(engine.decideXtermKeyEvent(toggleEv)).toBe('intercept')

      const shortcutsEv = keyEvent('/', { code: 'Slash', metaKey: true })
      Object.defineProperty(shortcutsEv, 'target', { value: xtermInput })
      expect(engine.decideXtermKeyEvent(shortcutsEv)).toBe('intercept')
    } finally {
      termContainer.remove()
    }
  })

  it('R05, R06 & R07: guards regular text inputs vs Monaco .inputarea, enforces modal dialog isolation, and locks during recording', () => {
    const engine = new KeybindingsEngine('mac', DEFAULT_KEYBINDINGS_SETTINGS)
    const detach = engine.attach(window)
    const onNextFile = vi.fn<() => void>()
    const onSidebar = vi.fn<() => void>()
    const onSearch = vi.fn<() => void>()

    const plainInput = document.createElement('input')
    const monacoWrapper = document.createElement('div')
    monacoWrapper.className = 'monaco-editor'
    const monacoInput = document.createElement('textarea')
    monacoInput.className = 'inputarea'
    monacoWrapper.appendChild(monacoInput)
    document.body.append(plainInput, monacoWrapper)

    try {
      engine.register('diff.nextFile', onNextFile)
      engine.register('navigation.toggleSidebar', onSidebar)
      engine.register('search.toggle', onSearch, { modalPolicy: 'search-exceptions' })

      // Regular <input> blocks non-allowInTextField chord Alt+].
      plainInput.focus()
      plainInput.dispatchEvent(keyEvent(']', { code: 'BracketRight', altKey: true }))
      expect(onNextFile).toHaveBeenCalledTimes(0)

      // Monaco .inputarea permits diff-scoped Alt+] once.
      monacoInput.focus()
      monacoInput.dispatchEvent(keyEvent(']', { code: 'BracketRight', altKey: true }))
      expect(onNextFile).toHaveBeenCalledTimes(1)

      // R07: Active recording lock suppresses all registered shortcuts until released.
      const releaseRecording = engine.beginRecording()
      window.dispatchEvent(keyEvent('b', { code: 'KeyB', metaKey: true }))
      expect(onSidebar).toHaveBeenCalledTimes(0)
      releaseRecording()
      window.dispatchEvent(keyEvent('b', { code: 'KeyB', metaKey: true }))
      expect(onSidebar).toHaveBeenCalledTimes(1)

      // R06: Open modal <dialog open> blocks background workspace shortcuts, while .workspace-context-dialog permits search.toggle.
      const modal = document.createElement('dialog')
      modal.setAttribute('open', '')
      const modalBtn = document.createElement('button')
      modal.appendChild(modalBtn)
      document.body.appendChild(modal)
      modalBtn.focus()

      modalBtn.dispatchEvent(keyEvent('b', { code: 'KeyB', metaKey: true }))
      modalBtn.dispatchEvent(keyEvent('k', { code: 'KeyK', metaKey: true }))
      expect(onSidebar).toHaveBeenCalledTimes(1)
      expect(onSearch).toHaveBeenCalledTimes(0)

      modal.classList.add('workspace-context-dialog')
      modalBtn.dispatchEvent(keyEvent('k', { code: 'KeyK', metaKey: true }))
      expect(onSearch).toHaveBeenCalledTimes(1)
      modal.remove()
    } finally {
      plainInput.remove()
      monacoWrapper.remove()
      detach()
    }
  })

  it('R09: enforces strict 3-action allowlist, source window identity, and exact nonce token on HTML sandbox postMessage', () => {
    const iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    const fakeFrameWindow = iframe.contentWindow
    expect(fakeFrameWindow).not.toBeNull()
    const token = 'sandbox_nonce_token_123456'

    try {
      expect(
        parseSandboxShortcutMessage(
          {
            source: fakeFrameWindow,
            data: { type: 'pact-sandbox-shortcut', token, action: 'toggle-expand' },
          },
          fakeFrameWindow,
          token,
        ),
      ).toBe('toggle-expand')
      expect(
        parseSandboxShortcutMessage(
          {
            source: fakeFrameWindow,
            data: { type: 'pact-sandbox-shortcut', token, action: 'close-preview' },
          },
          fakeFrameWindow,
          token,
        ),
      ).toBe('close-preview')

      // Reject arbitrary action IDs, mismatched token, or wrong source window.
      expect(
        parseSandboxShortcutMessage(
          {
            source: fakeFrameWindow,
            data: {
              type: 'pact-sandbox-shortcut',
              token,
              action: 'terminal.runPrimaryScript',
            },
          },
          fakeFrameWindow,
          token,
        ),
      ).toBeUndefined()
      expect(
        parseSandboxShortcutMessage(
          {
            source: fakeFrameWindow,
            data: { type: 'pact-sandbox-shortcut', token: 'wrong-token', action: 'escape' },
          },
          fakeFrameWindow,
          token,
        ),
      ).toBeUndefined()
      expect(
        parseSandboxShortcutMessage(
          {
            source: window,
            data: { type: 'pact-sandbox-shortcut', token, action: 'escape' },
          },
          fakeFrameWindow,
          token,
        ),
      ).toBeUndefined()
    } finally {
      iframe.remove()
    }
  })

  it('R10, R11 & R12: steps AppearanceTextSize without resetting theme/material, keeps local settings, and expands Mod+1..9', async () => {
    let stored: KeybindingsSettings = {
      revision: 1,
      terminalShortcutPolicy: 'pact-first',
      overrides: { 'session.selectByIndex': 'Mod+Alt+1..9' },
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Partial DesktopBridge test double for keybindings methods.
    window.pact = {
      getKeybindingsSettings: async () => ({ ok: true, value: stored }),
      updateKeybindingsSettings: async (input: KeybindingsSettingsUpdate) => {
        stored = {
          revision: input.expectedRevision + 1,
          terminalShortcutPolicy: input.terminalShortcutPolicy ?? stored.terminalShortcutPolicy,
          overrides: input.overrides ?? stored.overrides,
        }
        return { ok: true, value: stored }
      },
      onKeybindingsSettingsChanged: () => () => undefined,
    } as unknown as DesktopBridge

    const saveSpy = vi.fn<AppearanceSettingsFlow['save']>(async () => undefined)
    const baseAppearanceSettings: AppearanceSettings = {
      theme: 'dark',
      windowMaterial: 'translucent',
      materialOpacity: 85,
      textSize: 'default',
      conversationWidth: 'standard',
      revision: 1,
    }
    const appearanceFlow: AppearanceSettingsFlow = {
      snapshot: undefined,
      settings: baseAppearanceSettings,
      loading: false,
      saving: false,
      loadError: undefined,
      saveError: undefined,
      setPreview: () => undefined,
      save: saveSpy,
      saveMaterialOpacity: () => undefined,
      retry: () => undefined,
    }

    const jumpedIndices: number[] = []
    function GlobalHarness(): React.JSX.Element {
      const boxRef = useRef<HTMLDivElement>(null)
      useAppGlobalKeybindings({
        settingsPage: null,
        onboardingLocked: false,
        nativePresentationSuspended: false,
        appearance: appearanceFlow,
        openSettingsPage: () => undefined,
        backToWorkspace: () => undefined,
      })
      useKeybinding(
        'session.selectByIndex',
        (ctx) => {
          if (ctx.digitIndex !== undefined) {
            jumpedIndices.push(ctx.digitIndex)
          }
        },
        { scopeRef: boxRef },
      )
      const label = useShortcutLabel('session.selectByIndex')
      return (
        <div ref={boxRef} data-testid="range-label">
          {label}
        </div>
      )
    }

    render(
      <LocaleProvider>
        <KeybindingsProvider platform="darwin">
          <GlobalHarness />
        </KeybindingsProvider>
      </LocaleProvider>,
    )

    // Wait for async hydration from local window.pact.getKeybindingsSettings.
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('range-label').textContent).toBe('⌥⌘1–9')

    // R11: Mod+= steps textSize from 'default' -> 'large' without touching theme or windowMaterial.
    fireEvent.keyDown(window, { key: '=', code: 'Equal', metaKey: true })
    expect(saveSpy).toHaveBeenCalledWith('update', { textSize: 'large' })

    // Mod+- steps textSize from 'default' -> 'small'.
    fireEvent.keyDown(window, { key: '-', code: 'Minus', metaKey: true })
    expect(saveSpy).toHaveBeenCalledWith('update', { textSize: 'small' })

    // R12: Mod+Alt+4 dispatches session.selectByIndex for index 3, and conflict detection catches Mod+Alt+4 overlap!
    window.dispatchEvent(keyEvent('4', { code: 'Digit4', metaKey: true, altKey: true }))
    expect(jumpedIndices).toEqual([3])
    expect(findConflictingKeybinding('search.toggle', 'Mod+Alt+4', stored, 'mac', false)).toEqual({
      conflictingActionId: 'session.selectByIndex',
      conflictingChord: 'Mod+Alt+1..9',
    })
  })

  it('prevents [inert] background penetration, allows foreground .workspace-context-dialog diff shortcuts, routes dual Composers by focus containment, and fences stale/overlapping CAS RPCs', async () => {
    const engine = new KeybindingsEngine('mac', DEFAULT_KEYBINDINGS_SETTINGS)
    const detach = engine.attach(window)

    const inertBg = document.createElement('div')
    inertBg.setAttribute('inert', '')
    const narrowDialog = document.createElement('dialog')
    narrowDialog.setAttribute('open', '')
    narrowDialog.className = 'workspace-context-dialog'
    const diffInsideDialog = document.createElement('div')
    const diffBtn = document.createElement('button')
    diffInsideDialog.appendChild(diffBtn)
    narrowDialog.appendChild(diffInsideDialog)

    const mainComposer = document.createElement('div')
    mainComposer.setAttribute('data-pact-composer-editor', '')
    const mainTextarea = document.createElement('textarea')
    mainComposer.appendChild(mainTextarea)

    const sideComposer = document.createElement('div')
    sideComposer.setAttribute('data-pact-composer-editor', '')
    const sideTextarea = document.createElement('textarea')
    sideComposer.appendChild(sideTextarea)

    const termDock = document.createElement('section')
    termDock.className = 'pact-terminal-dock'
    const termTabBtn = document.createElement('button')
    termDock.appendChild(termTabBtn)

    document.body.append(inertBg, narrowDialog, mainComposer, sideComposer, termDock)

    try {
      const bgSearch = vi.fn<() => void>()
      const dialogNextHunk = vi.fn<() => void>()
      engine.register('search.toggle', bgSearch, {
        scopeRef: { current: inertBg },
        modalPolicy: 'search-exceptions',
      })
      engine.register('diff.nextHunk', dialogNextHunk, {
        scopeRef: { current: diffInsideDialog },
        modalPolicy: 'search-exceptions',
      })

      // Inert background workspace handler never fires; active diff inside .workspace-context-dialog fires!
      diffBtn.focus()
      diffBtn.dispatchEvent(keyEvent('k', { code: 'KeyK', metaKey: true }))
      expect(bgSearch).toHaveBeenCalledTimes(0)
      diffBtn.dispatchEvent(keyEvent('F7', { code: 'F7' }))
      expect(dialogNextHunk).toHaveBeenCalledTimes(1)
      narrowDialog.remove()

      // Dual Composer focus containment: priority-5 Main Composer wins over priority-10 Side Chat when Main has focus!
      const mainSteer = vi.fn<() => void>()
      const sideSteer = vi.fn<() => void>()
      const mainStop = vi.fn<() => void>()
      const sideStop = vi.fn<() => void>()
      engine.register('composer.steerQueued', mainSteer, {
        priority: 5,
        scopeRef: { current: mainComposer },
      })
      engine.register('composer.steerQueued', sideSteer, {
        priority: 10,
        scopeRef: { current: sideComposer },
      })
      engine.register('composer.stopRun', mainStop, {
        priority: 5,
        scopeRef: { current: mainComposer },
      })
      engine.register('composer.stopRun', sideStop, {
        priority: 10,
        scopeRef: { current: sideComposer },
      })

      mainTextarea.focus()
      mainTextarea.dispatchEvent(
        keyEvent('Enter', { code: 'Enter', metaKey: true, shiftKey: true }),
      )
      mainTextarea.dispatchEvent(keyEvent('.', { code: 'Period', metaKey: true }))
      expect(mainSteer).toHaveBeenCalledTimes(1)
      expect(sideSteer).toHaveBeenCalledTimes(0)
      expect(mainStop).toHaveBeenCalledTimes(1)
      expect(sideStop).toHaveBeenCalledTimes(0)

      // Terminal repeat & header arbitration: repeat Cmd+K returns 'intercept' (not 'clear'), and Cmd+K on terminal header under pact-first runs search.toggle!
      const liveSearch = vi.fn<() => void>()
      const liveClear = vi.fn<() => void>()
      engine.register('search.toggle', liveSearch)
      engine.register('terminal.clear', liveClear, { scopeRef: { current: termDock } })
      termTabBtn.focus()
      termTabBtn.dispatchEvent(keyEvent('k', { code: 'KeyK', metaKey: true }))
      expect(liveSearch).toHaveBeenCalledTimes(1)
      expect(liveClear).toHaveBeenCalledTimes(0)

      engine.configure(
        { ...DEFAULT_KEYBINDINGS_SETTINGS, terminalShortcutPolicy: 'terminal-first' },
        'mac',
      )
      const repeatClearEv = keyEvent('k', { code: 'KeyK', metaKey: true, repeat: true })
      Object.defineProperty(repeatClearEv, 'target', { value: termTabBtn })
      expect(engine.decideXtermKeyEvent(repeatClearEv)).toBe('intercept')
    } finally {
      inertBg.remove()
      narrowDialog.remove()
      mainComposer.remove()
      sideComposer.remove()
      termDock.remove()
      detach()
    }

    // Stale read & serialized concurrent writes in KeybindingsProvider:
    let resolveInitialRead!: (val: { ok: true; value: KeybindingsSettings }) => void
    let broadcastListener: ((next: KeybindingsSettings) => void) | undefined
    const seenExpectedRevisions: number[] = []
    let currentRev = 2

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled DesktopBridge slice for race verification.
    window.pact = {
      getKeybindingsSettings: () =>
        new Promise((resolve) => {
          resolveInitialRead = resolve
        }),
      updateKeybindingsSettings: async (input: KeybindingsSettingsUpdate) => {
        seenExpectedRevisions.push(input.expectedRevision)
        await Promise.resolve()
        currentRev = input.expectedRevision + 1
        return {
          ok: true,
          value: {
            revision: currentRev,
            terminalShortcutPolicy: input.terminalShortcutPolicy ?? 'pact-first',
            overrides: input.overrides ?? {},
          },
        }
      },
      onKeybindingsSettingsChanged: (fn: (next: KeybindingsSettings) => void) => {
        broadcastListener = fn
        return () => undefined
      },
    } as unknown as DesktopBridge

    const { useKeybindingsSettings } = await import('./KeybindingsProvider')
    function Controls(): React.JSX.Element {
      const { updateOverrides } = useKeybindingsSettings()
      const label = useShortcutLabel('search.toggle')
      return (
        <div>
          <div data-testid="race-label">{label}</div>
          <button
            type="button"
            data-testid="trigger-concurrent-saves"
            onClick={() => {
              void Promise.all([
                updateOverrides({ 'search.toggle': 'Mod+Alt+1' }),
                updateOverrides({ 'search.toggle': 'Mod+Alt+2' }),
              ])
            }}
          >
            Save twice
          </button>
        </div>
      )
    }

    render(
      <LocaleProvider>
        <KeybindingsProvider platform="darwin">
          <Controls />
        </KeybindingsProvider>
      </LocaleProvider>,
    )

    // Broadcast rev 2 arrives BEFORE initial getKeybindingsSettings resolves with stale rev 1!
    act(() => {
      broadcastListener?.({
        revision: 2,
        terminalShortcutPolicy: 'pact-first',
        overrides: { 'search.toggle': 'Mod+Alt+K' },
      })
    })
    expect(screen.getByTestId('race-label').textContent).toBe('⌥⌘K')

    await act(async () => {
      resolveInitialRead({
        ok: true,
        value: {
          revision: 1,
          terminalShortcutPolicy: 'pact-first',
          overrides: { 'search.toggle': 'Mod+Shift+Z' },
        },
      })
      await Promise.resolve()
    })
    // Stale rev 1 read MUST NOT overwrite rev 2!
    expect(screen.getByTestId('race-label').textContent).toBe('⌥⌘K')

    // Two overlapping updateOverrides calls serialize monotonically (expectedRevision 2 then 3, never 2 & 2)!
    fireEvent.click(screen.getByTestId('trigger-concurrent-saves'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(seenExpectedRevisions).toEqual([2, 3])
    expect(screen.getByTestId('race-label').textContent).toBe('⌥⌘2')
  })

  it('dispatches Monaco .native-edit-context shortcuts in capture phase once and isolates idle Main Composer Mod+. from running Side Chat', () => {
    const engine = new KeybindingsEngine('mac', DEFAULT_KEYBINDINGS_SETTINGS)
    const detach = engine.attach(window)

    const monacoWrapper = document.createElement('div')
    monacoWrapper.className = 'monaco-editor'
    const nativeEditContext = document.createElement('div')
    nativeEditContext.className = 'native-edit-context'
    nativeEditContext.setAttribute('role', 'textbox')
    nativeEditContext.tabIndex = 0
    // Simulate Monaco internal stopPropagation() on F7 / Mod+Alt+C at the editor element level.
    nativeEditContext.addEventListener('keydown', (ev) => {
      if (ev.key === 'F7' || (ev.metaKey && ev.altKey && ev.key.toLowerCase() === 'c')) {
        ev.stopPropagation()
      }
    })
    monacoWrapper.appendChild(nativeEditContext)

    const idleMainComposer = document.createElement('div')
    idleMainComposer.className = 'pact-conversation-input-dock'
    const mainToolbarBtn = document.createElement('button')
    const mainEditor = document.createElement('div')
    mainEditor.setAttribute('data-pact-composer-editor', '')
    const mainTextarea = document.createElement('textarea')
    mainEditor.appendChild(mainTextarea)
    idleMainComposer.append(mainToolbarBtn, mainEditor)

    const runningSideComposer = document.createElement('div')
    runningSideComposer.className = 'pact-conversation-input-dock'
    const sideEditor = document.createElement('div')
    sideEditor.setAttribute('data-pact-composer-editor', '')
    const sideTextarea = document.createElement('textarea')
    sideEditor.appendChild(sideTextarea)
    runningSideComposer.appendChild(sideEditor)

    document.body.append(monacoWrapper, idleMainComposer, runningSideComposer)

    try {
      const onNextHunk = vi.fn<() => void>()
      const onAddComment = vi.fn<() => void>()
      const onStopSideRun = vi.fn<() => void>()

      engine.register('diff.nextHunk', onNextHunk)
      engine.register('diff.addComment', onAddComment)
      // Main Composer is idle (so its stopRun handler is not registered), while Side Chat is running:
      engine.register('composer.stopRun', onStopSideRun, {
        priority: 10,
        scopeRef: { current: runningSideComposer },
      })

      nativeEditContext.focus()
      nativeEditContext.dispatchEvent(keyEvent('F7', { code: 'F7' }))
      nativeEditContext.dispatchEvent(keyEvent('c', { code: 'KeyC', metaKey: true, altKey: true }))
      expect(onNextHunk).toHaveBeenCalledTimes(1)
      expect(onAddComment).toHaveBeenCalledTimes(1)

      // Pressing Mod+. inside idle Main Composer (either textarea OR toolbar button in .pact-conversation-input-dock) must NOT stop the running Side Chat!
      mainTextarea.focus()
      mainTextarea.dispatchEvent(keyEvent('.', { code: 'Period', metaKey: true }))
      mainToolbarBtn.focus()
      mainToolbarBtn.dispatchEvent(keyEvent('.', { code: 'Period', metaKey: true }))
      expect(onStopSideRun).toHaveBeenCalledTimes(0)

      // Pressing Mod+. inside running Side Chat stops Side Chat.
      sideTextarea.focus()
      sideTextarea.dispatchEvent(keyEvent('.', { code: 'Period', metaKey: true }))
      expect(onStopSideRun).toHaveBeenCalledTimes(1)

      // Code Lens co-registered actions conflict cleanly (codeLens.toggle vs Mod+P, preview.closeTab vs F7).
      expect(
        findConflictingKeybinding(
          'codeLens.toggle',
          'Mod+P',
          DEFAULT_KEYBINDINGS_SETTINGS,
          'mac',
          false,
        ),
      ).toMatchObject({ conflictingActionId: 'codeLens.quickOpen' })
      expect(
        findConflictingKeybinding(
          'preview.closeTab',
          'F7',
          DEFAULT_KEYBINDINGS_SETTINGS,
          'mac',
          false,
        ),
      ).toMatchObject({ conflictingActionId: 'diff.nextHunk' })

      // conversation.addComment and composer.focus share default Mod+L (and custom shared chords)
      // without conflict, while rebinding conversation.addComment to Mod+K or Mod+Alt+C detects conflicts.
      expect(
        findConflictingKeybinding(
          'conversation.addComment',
          'Mod+L',
          DEFAULT_KEYBINDINGS_SETTINGS,
          'mac',
          false,
        ),
      ).toBeNull()
      expect(
        findConflictingKeybinding(
          'conversation.addComment',
          'Alt+L',
          {
            ...DEFAULT_KEYBINDINGS_SETTINGS,
            overrides: { 'composer.focus': 'Alt+L' },
          },
          'mac',
          false,
        ),
      ).toBeNull()
      expect(
        findConflictingKeybinding(
          'conversation.addComment',
          'Mod+K',
          DEFAULT_KEYBINDINGS_SETTINGS,
          'mac',
          false,
        ),
      ).toMatchObject({ conflictingActionId: 'search.toggle' })
      expect(
        findConflictingKeybinding(
          'conversation.addComment',
          'Mod+Alt+C',
          DEFAULT_KEYBINDINGS_SETTINGS,
          'mac',
          false,
        ),
      ).toMatchObject({ conflictingActionId: 'diff.addComment' })
    } finally {
      monacoWrapper.remove()
      idleMainComposer.remove()
      runningSideComposer.remove()
      detach()
    }
  })

  it('evaluates pre-winner when() predicate so Mod+L falls back to composer.focus when no message selection is active and allows aria-readonly textboxes', () => {
    const engine = new KeybindingsEngine('mac', DEFAULT_KEYBINDINGS_SETTINGS)
    const detach = engine.attach(window)
    const readOnlyDoc = document.createElement('div')
    readOnlyDoc.setAttribute('role', 'textbox')
    readOnlyDoc.setAttribute('aria-readonly', 'true')
    readOnlyDoc.tabIndex = 0
    document.body.appendChild(readOnlyDoc)

    try {
      let hasSelection = false
      const onFocusComposer = vi.fn<() => void>()
      const onAddMessageComment = vi.fn<() => void>()

      engine.register('composer.focus', onFocusComposer, { priority: 5 })
      engine.register('conversation.addComment', onAddMessageComment, {
        priority: 25,
        scopeRef: { current: readOnlyDoc },
        when: () => hasSelection,
      })

      readOnlyDoc.focus()
      readOnlyDoc.dispatchEvent(keyEvent('l', { code: 'KeyL', metaKey: true }))
      expect(onAddMessageComment).toHaveBeenCalledTimes(0)
      expect(onFocusComposer).toHaveBeenCalledTimes(1)

      hasSelection = true
      readOnlyDoc.dispatchEvent(keyEvent('l', { code: 'KeyL', metaKey: true }))
      expect(onAddMessageComment).toHaveBeenCalledTimes(1)
      expect(onFocusComposer).toHaveBeenCalledTimes(1)
    } finally {
      readOnlyDoc.remove()
      detach()
    }
  })
})
