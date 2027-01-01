// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_KEYBINDINGS_SETTINGS,
  type DesktopBridge,
  type KeybindingsSettings,
  type KeybindingsSettingsUpdate,
} from '@pact/contracts'

import { KeybindingsProvider } from '../../../app/keybindings/KeybindingsProvider'
import { LocaleProvider } from '../../../i18n/LocaleProvider'
import { ShortcutsSettingsView } from './ShortcutsSettingsView'

afterEach(() => {
  cleanup()
  if ('pact' in window) {
    Reflect.deleteProperty(window, 'pact')
  }
})

function installKeybindingsBridge(options?: {
  initial?: KeybindingsSettings
  isWeb?: boolean
  forceConflictOnce?: boolean
}): {
  getState: () => KeybindingsSettings
  updates: KeybindingsSettingsUpdate[]
} {
  let state: KeybindingsSettings = options?.initial ?? {
    ...DEFAULT_KEYBINDINGS_SETTINGS,
    overrides: {},
  }
  let conflictNext = Boolean(options?.forceConflictOnce)
  const updates: KeybindingsSettingsUpdate[] = []
  const listeners = new Set<(next: KeybindingsSettings) => void>()

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled DesktopBridge slice for ShortcutsSettingsView tests.
  window.pact = {
    ...(options?.isWeb
      ? {
          getClientEnvironment: () => ({
            kind: 'web' as const,
            hasLocalWorkspace: false,
          }),
        }
      : {}),
    getKeybindingsSettings: async () => ({ ok: true, value: state }),
    updateKeybindingsSettings: async (input: KeybindingsSettingsUpdate) => {
      updates.push(input)
      if (conflictNext) {
        conflictNext = false
        state = {
          revision: state.revision + 1,
          terminalShortcutPolicy: 'terminal-first',
          overrides: { 'search.toggle': 'Mod+Alt+S' },
        }
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'Revision mismatch.' },
        }
      }
      if (input.expectedRevision !== state.revision) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'Revision mismatch.' },
        }
      }
      state = {
        revision: state.revision + 1,
        terminalShortcutPolicy: input.terminalShortcutPolicy ?? state.terminalShortcutPolicy,
        overrides: input.overrides ?? state.overrides,
      }
      for (const listener of listeners) listener(state)
      return { ok: true, value: state }
    },
    onKeybindingsSettingsChanged: (listener: (next: KeybindingsSettings) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as DesktopBridge

  return {
    getState: () => state,
    updates,
  }
}

describe('ShortcutsSettingsView', () => {
  it('supports click-to-record, modifier-only silence, Escape cancel, Backspace unassign, inline conflict Replace, and Restore defaults', async () => {
    const bridge = installKeybindingsBridge()

    render(
      <LocaleProvider>
        <KeybindingsProvider platform="darwin" localTelemetryShortcut="CommandOrControl+Shift+9">
          <ShortcutsSettingsView />
        </KeybindingsProvider>
      </LocaleProvider>,
    )

    expect(await screen.findByTestId('shortcuts-settings-view')).toBeTruthy()
    const searchRecordBtn = screen.getByTestId('shortcut-record-search.toggle')
    expect(searchRecordBtn.textContent).toBe('⌘K')

    // Click to record -> modifier-only key stays recording -> Escape cancels without saving.
    fireEvent.click(searchRecordBtn)
    expect(searchRecordBtn.getAttribute('data-recording')).toBe('true')
    fireEvent.keyDown(window, { key: 'Meta', code: 'MetaLeft', metaKey: true })
    expect(searchRecordBtn.getAttribute('data-recording')).toBe('true')
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(searchRecordBtn.getAttribute('data-recording')).toBe('false')
    expect(bridge.updates).toHaveLength(0)

    // System-reserved (Cmd+Q) and active Local Telemetry shortcut (Cmd+Shift+9) are rejected inline.
    fireEvent.click(searchRecordBtn)
    fireEvent.keyDown(window, { key: 'q', code: 'KeyQ', metaKey: true })
    expect(screen.getByTestId('shortcut-rejection-search.toggle').textContent).toContain('reserved')

    fireEvent.keyDown(window, { key: '9', code: 'Digit9', metaKey: true, shiftKey: true })
    expect(screen.getByTestId('shortcut-rejection-search.toggle').textContent).toContain(
      'Local diagnostic snapshot',
    )
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })

    // Inline conflict detection: bind Cmd+K onto Toggle left sidebar -> Replace atomically unassigns Search workspace.
    const sidebarRecordBtn = screen.getByTestId('shortcut-record-navigation.toggleSidebar')
    fireEvent.click(sidebarRecordBtn)
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true })
    const conflictStrip = await screen.findByTestId('shortcut-conflict-navigation.toggleSidebar')
    expect(conflictStrip.textContent).toContain('Search workspace')

    fireEvent.click(screen.getByTestId('shortcut-conflict-replace-navigation.toggleSidebar'))
    await waitFor(() => {
      expect(bridge.getState().overrides).toEqual({
        'navigation.toggleSidebar': 'Mod+K',
        'search.toggle': null,
      })
    })
    expect(screen.getByTestId('shortcut-record-search.toggle').textContent).toBe('Unassigned')
    expect(screen.getByTestId('shortcuts-filter-modified').textContent).toContain('Modified (2)')

    // Rebind Search workspace to Cmd+Option+K, then Backspace to unassign, then Restore defaults.
    fireEvent.click(screen.getByTestId('shortcut-record-search.toggle'))
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true, altKey: true })
    await waitFor(() => {
      expect(screen.getByTestId('shortcut-record-search.toggle').textContent).toBe('⌥⌘K')
    })

    fireEvent.click(screen.getByTestId('shortcut-record-search.toggle'))
    fireEvent.keyDown(window, { key: 'Backspace', code: 'Backspace' })
    await waitFor(() => {
      expect(screen.getByTestId('shortcut-record-search.toggle').textContent).toBe('Unassigned')
    })

    fireEvent.click(screen.getByTestId('shortcuts-restore-defaults'))
    await waitFor(() => {
      expect(bridge.getState()).toMatchObject({
        terminalShortcutPolicy: 'pact-first',
        overrides: {},
      })
    })
    expect(screen.getByTestId('shortcut-record-search.toggle').textContent).toBe('⌘K')
  })

  it('reloads authoritative settings on CAS conflict, filters modified rows, and hides desktopOnly actions on Pact Web', async () => {
    installKeybindingsBridge({ isWeb: true, forceConflictOnce: true })

    render(
      <LocaleProvider>
        <KeybindingsProvider platform="win32">
          <ShortcutsSettingsView />
        </KeybindingsProvider>
      </LocaleProvider>,
    )

    expect(await screen.findByTestId('shortcuts-web-notice')).toBeTruthy()
    // desktopOnly actions (e.g. editor.openPreferred) are hidden on Web.
    expect(screen.queryByTestId('shortcut-record-editor.openPreferred')).toBeNull()

    // Triggering policy update hits simulated CAS CONFLICT -> reloads authoritative revision & shows alert.
    fireEvent.click(screen.getByTestId('terminal-policy-terminal-first'))
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Latest settings have been loaded',
    )
    await waitFor(() => {
      expect(screen.getByTestId('shortcut-record-search.toggle').textContent).toBe('Ctrl+Alt+S')
    })

    // Filter Modified shows only Search workspace.
    fireEvent.click(screen.getByTestId('shortcuts-filter-modified'))
    expect(screen.getByTestId('shortcut-record-search.toggle')).toBeTruthy()
    expect(screen.queryByTestId('shortcut-record-navigation.toggleSidebar')).toBeNull()
  })

  it('unbinds all multi-scope conflicting actions atomically on Replace and rejects Shift-only digit-range bindings', async () => {
    const bridge = installKeybindingsBridge()

    render(
      <LocaleProvider>
        <KeybindingsProvider platform="darwin">
          <ShortcutsSettingsView />
        </KeybindingsProvider>
      </LocaleProvider>,
    )

    expect(await screen.findByTestId('shortcuts-settings-view')).toBeTruthy()

    // Shift+1 on session.selectByIndex is rejected with range_requires_modifier (prevents !@#$%^&*( hijack).
    fireEvent.click(screen.getByTestId('shortcut-record-session.selectByIndex'))
    fireEvent.keyDown(window, { key: '!', code: 'Digit1', shiftKey: true })
    expect(screen.getByTestId('shortcut-rejection-session.selectByIndex').textContent).toContain(
      'Hold Cmd, Ctrl, or Alt',
    )
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })

    // Mod+Shift+F is bound by default to BOTH preview.toggleHtmlExpand (preview) and codeLens.searchInProject (codeLens).
    // Binding global app.openSettings to Mod+Shift+F must list both and unbind both in a single CAS write on Replace!
    fireEvent.click(screen.getByTestId('shortcut-record-app.openSettings'))
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF', metaKey: true, shiftKey: true })

    const conflictStrip = await screen.findByTestId('shortcut-conflict-app.openSettings')
    expect(conflictStrip.textContent).toContain('Expand or restore HTML preview')
    expect(conflictStrip.textContent).toContain('Search in project')

    fireEvent.click(screen.getByTestId('shortcut-conflict-replace-app.openSettings'))
    await waitFor(() => {
      expect(bridge.updates).toHaveLength(1)
      expect(bridge.getState().overrides).toEqual({
        'app.openSettings': 'Mod+Shift+F',
        'preview.toggleHtmlExpand': null,
        'codeLens.searchInProject': null,
      })
    })

    // Resetting preview.toggleHtmlExpand (default Mod+Shift+F) detects the conflict with app.openSettings instead of creating duplicate active chords!
    fireEvent.click(screen.getByTestId('shortcut-reset-preview.toggleHtmlExpand'))
    const resetConflict = await screen.findByTestId('shortcut-conflict-preview.toggleHtmlExpand')
    expect(resetConflict.textContent).toContain('Open settings')

    // Focusing the search input while a row is recording immediately cancels recording so Backspace edits search text instead of unbinding!
    const searchRecordBtn = screen.getByTestId('shortcut-record-search.toggle')
    fireEvent.click(searchRecordBtn)
    expect(searchRecordBtn.getAttribute('data-recording')).toBe('true')
    const searchInput = screen.getByTestId('shortcuts-search-input')
    fireEvent.focusIn(searchInput)
    expect(searchRecordBtn.getAttribute('data-recording')).toBe('false')
    fireEvent.keyDown(searchInput, { key: 'Backspace', code: 'Backspace' })
    expect(screen.getByTestId('shortcut-record-search.toggle').textContent).toBe('⌘K')

    // Secondary bindings (e.g. search.toggle secondary Mod+Shift+K) are also caught by conflict detection.
    fireEvent.click(screen.getByTestId('shortcut-record-navigation.toggleSidebar'))
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true, shiftKey: true })
    const secondaryConflict = await screen.findByTestId(
      'shortcut-conflict-navigation.toggleSidebar',
    )
    expect(secondaryConflict.textContent).toContain('Search workspace')
  })
})
