import { describe, expect, it } from 'vitest'

import {
  DEFAULT_KEYBINDINGS_SETTINGS,
  expandDigitRangeKeybindingChord,
  isDigitRangeKeybindingChord,
  isValidKeybindingChord,
  KEYBINDING_ACTION_IDS,
  keybindingsOverridesSchema,
  keybindingsSettingsSchema,
  keybindingsSettingsUpdateSchema,
  MAX_KEYBINDING_CHORD_LENGTH,
  MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES,
} from './keybindings.js'

describe('@pact/contracts keybindings schema and chord validation', () => {
  it('registers all 58 canonical keybinding action IDs without duplicates', () => {
    expect(KEYBINDING_ACTION_IDS.length).toBe(58)
    expect(new Set(KEYBINDING_ACTION_IDS).size).toBe(KEYBINDING_ACTION_IDS.length)
  })

  it('validates single-chord hotkeys and rejects sequences, whitespace, control characters, and overlong strings', () => {
    expect(isValidKeybindingChord('Mod+K', 'search.toggle')).toBe(true)
    expect(isValidKeybindingChord('Mod+L', 'conversation.addComment')).toBe(true)
    expect(isValidKeybindingChord('Control+`', 'terminal.toggle')).toBe(true)
    expect(isValidKeybindingChord('F6', 'workspace.focusNext')).toBe(true)
    expect(isValidKeybindingChord('Mod+Shift+[', 'session.previous')).toBe(true)

    // Multi-chord sequences, empty strings, spaces, control chars, and >64 chars are rejected.
    expect(isValidKeybindingChord('', 'search.toggle')).toBe(false)
    expect(isValidKeybindingChord('g i', 'search.toggle')).toBe(false)
    expect(isValidKeybindingChord('Mod+K Mod+S', 'search.toggle')).toBe(false)
    expect(isValidKeybindingChord('Mod+K\n', 'search.toggle')).toBe(false)
    expect(isValidKeybindingChord(`Mod+${'A'.repeat(MAX_KEYBINDING_CHORD_LENGTH)}`)).toBe(false)
  })

  it('restricts +1..9 digit-range chords exclusively to session.selectByIndex with at least one modifier (R12)', () => {
    expect(isDigitRangeKeybindingChord('Mod+1..9')).toBe(true)
    expect(isValidKeybindingChord('Mod+1..9', 'session.selectByIndex')).toBe(true)
    expect(isValidKeybindingChord('Control+Alt+1..9', 'session.selectByIndex')).toBe(true)

    // Bare 1..9 or Shift-only 1..9 is invalid; ordinary single chords are rejected on session.selectByIndex;
    // range chords and bare unmodified letters/Shift-letters/modifier-only tokens are rejected.
    expect(isValidKeybindingChord('1..9', 'session.selectByIndex')).toBe(false)
    expect(isValidKeybindingChord('Shift+1..9', 'session.selectByIndex')).toBe(false)
    expect(isValidKeybindingChord('Mod+1', 'session.selectByIndex')).toBe(false)
    expect(isValidKeybindingChord('Mod+1..9', 'search.toggle')).toBe(false)
    expect(isValidKeybindingChord('a', 'search.toggle')).toBe(false)
    expect(isValidKeybindingChord('Shift+A', 'search.toggle')).toBe(false)
    expect(isValidKeybindingChord('Control', 'search.toggle')).toBe(false)

    expect(expandDigitRangeKeybindingChord('Mod+Alt+1..9')).toEqual([
      'Mod+Alt+1',
      'Mod+Alt+2',
      'Mod+Alt+3',
      'Mod+Alt+4',
      'Mod+Alt+5',
      'Mod+Alt+6',
      'Mod+Alt+7',
      'Mod+Alt+8',
      'Mod+Alt+9',
    ])
    expect(expandDigitRangeKeybindingChord('1..9')).toBeNull()
  })

  it('validates sparse overrides, CAS update payloads, and 32 KiB UTF-8 wire budgets', () => {
    expect(keybindingsSettingsSchema.parse(DEFAULT_KEYBINDINGS_SETTINGS)).toEqual({
      revision: 0,
      terminalShortcutPolicy: 'pact-first',
      overrides: {},
    })

    const validOverrides = keybindingsOverridesSchema.parse({
      'search.toggle': 'Mod+Alt+K',
      'navigation.toggleSidebar': null,
      'session.selectByIndex': 'Control+1..9',
    })
    expect(validOverrides['search.toggle']).toBe('Mod+Alt+K')
    expect(validOverrides['navigation.toggleSidebar']).toBeNull()

    // Reject unknown action IDs or invalid chords per action.
    expect(
      keybindingsOverridesSchema.safeParse({
        'search.toggle': 'Mod+1..9',
      }).success,
    ).toBe(false)

    // Update requires expectedRevision and at least one mutable field.
    expect(
      keybindingsSettingsUpdateSchema.safeParse({
        expectedRevision: 0,
      }).success,
    ).toBe(false)
    expect(
      keybindingsSettingsUpdateSchema.safeParse({
        expectedRevision: 2,
        terminalShortcutPolicy: 'terminal-first',
      }).success,
    ).toBe(true)

    // Enforce wire byte bound against unexpected extra properties via strictObject and refine.
    expect(MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES).toBe(32_768)
    expect(
      keybindingsSettingsSchema.safeParse({
        ...DEFAULT_KEYBINDINGS_SETTINGS,
        extra: 'x',
      }).success,
    ).toBe(false)
  })
})
