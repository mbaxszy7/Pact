import { isHotkeySequence, parseHotkey, validateHotkey, type HotkeyChord } from '@tanstack/hotkeys'

import { KEYBINDING_ACTION_IDS, MAX_KEYBINDING_CHORD_LENGTH } from './channels.js'

export { KEYBINDING_ACTION_IDS, MAX_KEYBINDING_CHORD_LENGTH }
export { utf8ByteLength } from './utf8.js'

export type KeybindingActionId = (typeof KEYBINDING_ACTION_IDS)[number]
export type TerminalShortcutPolicy = 'pact-first' | 'terminal-first'
export type KeybindingsOverrides = Partial<Record<KeybindingActionId, string | null>>
export type KeybindingsSettings = {
  revision: number
  terminalShortcutPolicy: TerminalShortcutPolicy
  overrides: KeybindingsOverrides
}
export type KeybindingsSettingsUpdate = {
  expectedRevision: number
  terminalShortcutPolicy?: TerminalShortcutPolicy | undefined
  overrides?: KeybindingsOverrides | undefined
}

export const DEFAULT_TERMINAL_SHORTCUT_POLICY = 'pact-first'
export const MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES = 32_768
export const SESSION_SELECT_BY_INDEX_RANGE_SUFFIX = '+1..9'

export const DEFAULT_KEYBINDINGS_SETTINGS: KeybindingsSettings = {
  revision: 0,
  terminalShortcutPolicy: DEFAULT_TERMINAL_SHORTCUT_POLICY,
  overrides: {},
}

export function isDigitRangeKeybindingChord(chord: string): boolean {
  return chord.trim().endsWith(SESSION_SELECT_BY_INDEX_RANGE_SUFFIX)
}

function validHotkey(value: string): value is HotkeyChord {
  return validateHotkey(value).valid
}

export function isValidKeybindingChord(chord: string, actionId?: KeybindingActionId): boolean {
  if (!chord || chord.length > MAX_KEYBINDING_CHORD_LENGTH || /[\s\p{Cc}]/u.test(chord)) {
    return false
  }
  const range = isDigitRangeKeybindingChord(chord)
  if (actionId !== undefined && range !== (actionId === 'session.selectByIndex')) return false
  const probe = range ? chord.slice(0, -SESSION_SELECT_BY_INDEX_RANGE_SUFFIX.length) + '+1' : chord
  if (!validHotkey(probe) || isHotkeySequence(probe)) return false

  const { key, modifiers } = parseHotkey(probe, 'mac')
  if (!key || ['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return false
  const hasNonShiftModifier = modifiers.some((modifier) => modifier !== 'Shift')
  return hasNonShiftModifier || (!range && /^F(?:[1-9]|1[0-9]|2[0-4])$/iu.test(key))
}

export function expandDigitRangeKeybindingChord(chord: string): readonly string[] | null {
  if (!isValidKeybindingChord(chord, 'session.selectByIndex')) return null
  const modifiers = chord.slice(0, -SESSION_SELECT_BY_INDEX_RANGE_SUFFIX.length)
  return Array.from({ length: 9 }, (_, i) => `${modifiers}+${i + 1}`)
}
