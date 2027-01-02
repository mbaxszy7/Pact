import {
  areHotkeysEqual,
  formatForAria,
  formatForDisplay,
  isHotkeySequence,
  matchesKeyboardEvent,
  PUNCTUATION_CODE_MAP,
  validateHotkey,
  type HotkeyChord,
} from '@tanstack/hotkeys'

import {
  DEFAULT_KEYBINDINGS_SETTINGS,
  expandDigitRangeKeybindingChord,
  isDigitRangeKeybindingChord,
  isValidKeybindingChord,
  SESSION_SELECT_BY_INDEX_RANGE_SUFFIX,
  type KeybindingActionId,
  type KeybindingsSettings,
  type TerminalShortcutPolicy,
} from '@pact/contracts'

import {
  doKeybindingScopesConflict,
  getKeybindingDefinition,
  KEYBINDING_DEFINITIONS,
  type KeybindingDefinition,
  type KeybindingPlatform,
  type KeybindingScope,
} from './catalog'

export interface KeybindingHandlerContext {
  readonly event: KeyboardEvent
  readonly actionId: KeybindingActionId
  /** Present (`0..8`) when matched via `session.selectByIndex` (`Mod+1..9`). */
  readonly digitIndex?: number | undefined
}

export type KeybindingHandler = (context: KeybindingHandlerContext) => void | boolean

export interface ScopeElementRefLike {
  readonly current: HTMLElement | null
}

export interface KeybindingRegistrationOptions {
  readonly enabled?: boolean | undefined
  readonly priority?: number | undefined
  readonly scopeRef?: ScopeElementRefLike | undefined
  /**
   * Optional pre-winner guard evaluated before scoring candidates. Returning `false` skips this
   * registration so lower-priority bindings on the same chord (e.g. `composer.focus`) can win.
   */
  readonly when?: ((event: KeyboardEvent) => boolean) | undefined
  /**
   * `'none'` (default): blocked when any blocking `<dialog open>` is present outside `scopeRef`.
   * `'search-exceptions'`: allows `.workspace-context-dialog` and `[data-provider-usage-popover]`.
   * `'always'`: allowed even when a modal dialog is open (e.g. closing an already-open Search modal).
   */
  readonly modalPolicy?: 'none' | 'search-exceptions' | 'always' | undefined
}

interface RegisteredHandlerEntry {
  readonly id: number
  readonly actionId: KeybindingActionId
  handler: KeybindingHandler
  enabled: boolean
  priority: number
  scopeRef: ScopeElementRefLike | undefined
  when: ((event: KeyboardEvent) => boolean) | undefined
  modalPolicy: 'none' | 'search-exceptions' | 'always'
}

interface CompiledBindingCandidate {
  readonly actionId: KeybindingActionId
  readonly definition: KeybindingDefinition
  readonly chord: HotkeyChord
  readonly digitIndex?: number | undefined
  readonly isCustomOverride: boolean
  readonly isSecondaryDefault: boolean
}

const SCOPE_TIER: Readonly<Record<KeybindingScope, number>> = {
  composer: 60,
  terminal: 55,
  codeLens: 50,
  diff: 45,
  preview: 40,
  workspace: 20,
  global: 10,
}

/**
 * Bare terminal control characters (`Ctrl+<A..Z>` without Shift/Alt/Meta) must always pass
 * through to the underlying PTY shell (SIGINT, EOF, tmux prefix Ctrl+B, readline Ctrl+K/N/P/R/W, etc.).
 */
function isProtectedTerminalBareCtrlLetter(event: KeyboardEvent): boolean {
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
  if (event.key.length === 1 && /^[a-z]$/iu.test(event.key)) return true
  return /^Key[A-Z]$/u.test(event.code || '')
}

const SYSTEM_RESERVED_MAC = new Set(['Mod+Q', 'Mod+H', 'Mod+M', 'Mod+Tab', 'Mod+Space'])
const SYSTEM_RESERVED_WIN = new Set(['Alt+F4', 'Alt+Tab', 'Control+Alt+Delete'])

function isHotkeyChord(value: string): value is HotkeyChord {
  return validateHotkey(value).valid
}

export function isRegisterableChord(value: string): value is HotkeyChord {
  return isHotkeyChord(value) && !isHotkeySequence(value)
}

export function areKeybindingChordsEqual(
  left: string,
  right: string,
  platform: KeybindingPlatform,
): boolean {
  const leftRange = isDigitRangeKeybindingChord(left)
  const rightRange = isDigitRangeKeybindingChord(right)
  if (leftRange || rightRange) {
    if (leftRange !== rightRange) return false
    const leftProbe = left.slice(0, -SESSION_SELECT_BY_INDEX_RANGE_SUFFIX.length) + '+1'
    const rightProbe = right.slice(0, -SESSION_SELECT_BY_INDEX_RANGE_SUFFIX.length) + '+1'
    if (!isRegisterableChord(leftProbe) || !isRegisterableChord(rightProbe)) {
      return left === right
    }
    return areHotkeysEqual(leftProbe, rightProbe, platform)
  }
  if (!isRegisterableChord(left) || !isRegisterableChord(right)) {
    return left === right
  }
  return areHotkeysEqual(left, right, platform)
}

export function resolvePrimaryBindingChord(
  actionId: KeybindingActionId,
  settings: KeybindingsSettings,
  platform: KeybindingPlatform,
): string | null {
  const override = settings.overrides[actionId]
  if (override === null) return null
  if (typeof override === 'string' && isValidKeybindingChord(override, actionId)) {
    return override
  }
  return getKeybindingDefinition(actionId).defaultBindings[platform]
}

export function isActionModified(
  actionId: KeybindingActionId,
  settings: KeybindingsSettings,
  platform: KeybindingPlatform,
): boolean {
  const override = settings.overrides[actionId]
  if (override === undefined) return false
  const defaultChord = getKeybindingDefinition(actionId).defaultBindings[platform]
  if (override === null) return defaultChord !== null
  if (defaultChord === null) return true
  return !areKeybindingChordsEqual(override, defaultChord, platform)
}

export function formatKeybindingForDisplay(
  chord: string | null | undefined,
  platform: KeybindingPlatform,
): string | null {
  if (!chord) return null
  if (isDigitRangeKeybindingChord(chord)) {
    const probe = chord.slice(0, -SESSION_SELECT_BY_INDEX_RANGE_SUFFIX.length) + '+1'
    const formatted = formatSingleChordDisplay(probe, platform)
    return formatted.endsWith('1') ? `${formatted.slice(0, -1)}1–9` : `${formatted} 1–9`
  }
  return formatSingleChordDisplay(chord, platform)
}

function formatSingleChordDisplay(chord: string, platform: KeybindingPlatform): string {
  const raw = isRegisterableChord(chord) ? formatForDisplay(chord, { platform }) : chord
  if (platform !== 'mac') return raw
  const parts = raw.split(' ').filter(Boolean)
  if (parts.length <= 1) return raw
  const key = parts[parts.length - 1]!
  const mods = parts.slice(0, -1).join('')
  return `${mods}${key}`
}

export function formatKeybindingForAria(
  chord: string | null | undefined,
  platform: KeybindingPlatform,
): string | null {
  if (!chord) return null
  if (isDigitRangeKeybindingChord(chord)) {
    const expanded = expandDigitRangeKeybindingChord(chord)
    if (!expanded) return null
    return expanded
      .map((item) => (isRegisterableChord(item) ? formatForAria(item, { platform }) : undefined))
      .filter((item): item is string => Boolean(item))
      .join(' ')
  }
  return isRegisterableChord(chord) ? (formatForAria(chord, { platform }) ?? null) : null
}

export function normalizeElectronAcceleratorToChord(
  accelerator: string | null | undefined,
): string | null {
  if (!accelerator) return null
  const parts = accelerator
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return null
  const mapped = parts.map((part) => {
    const lower = part.toLowerCase()
    if (lower === 'cmdorctrl' || lower === 'commandorcontrol') return 'Mod'
    if (lower === 'cmd' || lower === 'command' || lower === 'super') return 'Meta'
    if (lower === 'ctrl' || lower === 'control') return 'Control'
    if (lower === 'alt' || lower === 'option') return 'Alt'
    if (lower === 'shift') return 'Shift'
    return part.length === 1 ? part.toUpperCase() : part
  })
  const joined = mapped.join('+')
  return isValidKeybindingChord(joined) ? joined : null
}

export function isSystemReservedChord(chord: string, platform: KeybindingPlatform): boolean {
  const probe = isDigitRangeKeybindingChord(chord)
    ? chord.slice(0, -SESSION_SELECT_BY_INDEX_RANGE_SUFFIX.length) + '+1'
    : chord
  const set = platform === 'mac' ? SYSTEM_RESERVED_MAC : SYSTEM_RESERVED_WIN
  for (const reserved of set) {
    if (areKeybindingChordsEqual(probe, reserved, platform)) return true
  }
  return false
}

export function keyboardEventToRecordedChord(
  event: KeyboardEvent,
  platform: KeybindingPlatform,
  actionId: KeybindingActionId,
):
  | { readonly ok: true; readonly chord: string }
  | {
      readonly ok: false
      readonly reason: 'modifier_only' | 'reserved_system' | 'range_requires_modifier' | 'invalid'
      readonly attempted?: string | undefined
    } {
  if (
    event.isComposing ||
    event.keyCode === 229 ||
    event.key === 'Dead' ||
    event.key === 'Process'
  ) {
    return { ok: false, reason: 'invalid' }
  }
  if (
    event.key === 'Control' ||
    event.key === 'Shift' ||
    event.key === 'Alt' ||
    event.key === 'Meta' ||
    event.key === 'OS'
  ) {
    return { ok: false, reason: 'modifier_only' }
  }
  if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) {
    return { ok: false, reason: 'invalid' }
  }

  const mods: string[] = []
  const primaryMod = platform === 'mac' ? event.metaKey : event.ctrlKey
  if (primaryMod) mods.push('Mod')
  if (platform === 'mac' && event.ctrlKey) mods.push('Control')
  if (platform !== 'mac' && event.metaKey) mods.push('Meta')
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')

  const keyToken = resolveRecordedKeyToken(event)
  if (!keyToken) return { ok: false, reason: 'invalid' }

  const hasCommandModifier = primaryMod || event.ctrlKey || event.metaKey || event.altKey

  if (actionId === 'session.selectByIndex') {
    if (!/^[1-9]$/u.test(keyToken) || !hasCommandModifier) {
      return { ok: false, reason: 'range_requires_modifier' }
    }
    const rangeChord = `${mods.join('+')}${SESSION_SELECT_BY_INDEX_RANGE_SUFFIX}`
    if (!isValidKeybindingChord(rangeChord, actionId)) {
      return { ok: false, reason: 'invalid', attempted: rangeChord }
    }
    return { ok: true, chord: rangeChord }
  }

  const isFunctionKey = /^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(keyToken)
  if (!hasCommandModifier && !isFunctionKey) {
    return { ok: false, reason: 'invalid' }
  }

  const chord = mods.length > 0 ? `${mods.join('+')}+${keyToken}` : keyToken
  if (!isValidKeybindingChord(chord, actionId)) {
    return { ok: false, reason: 'invalid', attempted: chord }
  }
  if (isSystemReservedChord(chord, platform)) {
    return { ok: false, reason: 'reserved_system', attempted: chord }
  }
  return { ok: true, chord }
}

function resolveRecordedKeyToken(event: KeyboardEvent): string | null {
  const key = event.key
  if (key === 'Dead' || key === 'Process') return null
  // Prefer logical ASCII letter whenever event.key is an ASCII letter (including Alt+letter on
  // QWERTZ/AZERTY) to match @tanstack/hotkeys runtime semantics; fall back to physical Key* only
  // for non-ASCII output (Cyrillic/Greek/Hebrew layouts or macOS Option symbol output).
  if (key && /^[a-z]$/iu.test(key)) {
    return key.toUpperCase()
  }
  const code = event.code || ''
  if (/^Key([A-Z])$/u.test(code)) return code.slice(3)
  if (/^Digit([0-9])$/u.test(code)) return code.slice(5)
  const punctMap: Readonly<Record<string, string>> = PUNCTUATION_CODE_MAP
  const mappedPunct = punctMap[code]
  if (mappedPunct) return mappedPunct
  if (!key || key === 'Unidentified') return null
  if (key === ' ') return 'Space'
  if (key.length === 1) return key.toUpperCase()
  return key
}

export interface KeybindingConflictMatch {
  readonly conflictingActionId: KeybindingActionId
  readonly conflictingChord: string
}

function isCodeLensHostedAction(def: KeybindingDefinition): boolean {
  return (
    def.scope === 'codeLens' ||
    def.scope === 'diff' ||
    def.id === 'codeLens.toggle' ||
    def.id === 'preview.closeTab' ||
    def.id === 'navigation.toggleSidebar'
  )
}

function doActionsConflict(left: KeybindingDefinition, right: KeybindingDefinition): boolean {
  // conversation.addComment only wins while a quotable message/Plan/Report selection is active;
  // otherwise Mod+L falls through cleanly to composer.focus.
  if (
    (left.id === 'conversation.addComment' && right.id === 'composer.focus') ||
    (right.id === 'conversation.addComment' && left.id === 'composer.focus')
  ) {
    return false
  }
  if (doKeybindingScopesConflict(left.scope, right.scope)) return true
  // terminal.new is dispatched globally across the workspace even when the terminal is not focused.
  if (
    (left.id === 'terminal.new' && doKeybindingScopesConflict('workspace', right.scope)) ||
    (right.id === 'terminal.new' && doKeybindingScopesConflict(left.scope, 'workspace'))
  ) {
    return true
  }
  // Actions co-registered inside Code Lens Workbench (useCodeReviewKeybindings) share one active scope.
  if (isCodeLensHostedAction(left) && isCodeLensHostedAction(right)) {
    return true
  }
  return false
}

export function findConflictingKeybindings(
  targetActionId: KeybindingActionId,
  candidateChord: string,
  settings: KeybindingsSettings,
  platform: KeybindingPlatform,
  isWeb: boolean,
): readonly KeybindingConflictMatch[] {
  const targetDef = getKeybindingDefinition(targetActionId)
  const isResetToDefault =
    targetDef.defaultBindings[platform] !== null &&
    areKeybindingChordsEqual(candidateChord, targetDef.defaultBindings[platform], platform)
  const candidateRoots = [
    candidateChord,
    ...(isResetToDefault ? (targetDef.secondaryBindings?.[platform] ?? []) : []),
  ]
  const candidateExpanded = candidateRoots.flatMap((chord) =>
    isDigitRangeKeybindingChord(chord) ? (expandDigitRangeKeybindingChord(chord) ?? []) : [chord],
  )

  const matches: KeybindingConflictMatch[] = []
  for (const def of KEYBINDING_DEFINITIONS) {
    if (def.id === targetActionId) continue
    if (isWeb && def.desktopOnly) continue
    if (!doActionsConflict(targetDef, def)) continue
    const existingPrimary = resolvePrimaryBindingChord(def.id, settings, platform)
    if (!existingPrimary) continue
    const hasCustomOverride = typeof settings.overrides[def.id] === 'string'
    const existingRoots = [
      existingPrimary,
      ...(!hasCustomOverride ? (def.secondaryBindings?.[platform] ?? []) : []),
    ]
    const existingExpanded = existingRoots.flatMap((chord) =>
      isDigitRangeKeybindingChord(chord) ? (expandDigitRangeKeybindingChord(chord) ?? []) : [chord],
    )
    let matched = false
    for (const left of candidateExpanded) {
      if (matched) break
      for (const right of existingExpanded) {
        if (areKeybindingChordsEqual(left, right, platform)) {
          matches.push({ conflictingActionId: def.id, conflictingChord: existingPrimary })
          matched = true
          break
        }
      }
    }
  }
  return matches
}

export function findConflictingKeybinding(
  targetActionId: KeybindingActionId,
  candidateChord: string,
  settings: KeybindingsSettings,
  platform: KeybindingPlatform,
  isWeb: boolean,
): KeybindingConflictMatch | null {
  return (
    findConflictingKeybindings(targetActionId, candidateChord, settings, platform, isWeb)[0] ?? null
  )
}

function isMonacoEditorInput(target: HTMLElement): boolean {
  return (
    Boolean(target.closest('.monaco-editor')) &&
    (target.classList.contains('inputarea') ||
      target.classList.contains('native-edit-context') ||
      target.getAttribute('aria-label') === 'Monaco hidden input')
  )
}

function isComposerInputTarget(target: HTMLElement): boolean {
  return Boolean(target.closest('.pact-composer-editor, [data-pact-composer-editor]'))
}

function isTerminalTarget(target: HTMLElement): boolean {
  return Boolean(target.closest('.xterm, .pact-terminal-dock, [data-pact-terminal-panel]'))
}

function isXtermInputTarget(target: HTMLElement): boolean {
  return Boolean(target.closest('.xterm'))
}

function isEditableTextTarget(target: HTMLElement): boolean {
  if (isMonacoEditorInput(target) || isXtermInputTarget(target)) return false
  const tag = target.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target instanceof HTMLInputElement) {
    const type = target.type?.toLowerCase() || 'text'
    return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color'].includes(
      type,
    )
  }
  if (target.isContentEditable) return true
  return (
    target.getAttribute('role') === 'textbox' && target.getAttribute('aria-readonly') !== 'true'
  )
}

export function isEditableOrEditorFocus(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false
  return (
    isEditableTextTarget(element) || isMonacoEditorInput(element) || isXtermInputTarget(element)
  )
}

function findBlockingModalDialog(
  allowSearchExceptions: boolean,
  doc: Document,
): HTMLElement | null {
  const selector = allowSearchExceptions
    ? 'dialog[open]:not(.workspace-context-dialog):not([data-provider-usage-popover])'
    : 'dialog[open]'
  const dialogs = doc.querySelectorAll<HTMLElement>(selector)
  for (let i = dialogs.length - 1; i >= 0; i -= 1) {
    const dialog = dialogs[i]!
    if (!dialog.isConnected) continue
    if (dialog.closest('[inert], [hidden], [aria-hidden="true"]')) continue
    return dialog
  }
  return null
}

function compileCandidates(
  settings: KeybindingsSettings,
  platform: KeybindingPlatform,
): readonly CompiledBindingCandidate[] {
  const list: CompiledBindingCandidate[] = []
  for (const def of KEYBINDING_DEFINITIONS) {
    const override = settings.overrides[def.id]
    if (override === null) continue
    const isCustomOverride = typeof override === 'string'
    const primary = isCustomOverride ? override : def.defaultBindings[platform]
    if (primary) {
      if (isDigitRangeKeybindingChord(primary)) {
        const expanded = expandDigitRangeKeybindingChord(primary)
        if (expanded) {
          expanded.forEach((chord, idx) => {
            if (!isRegisterableChord(chord)) return
            list.push({
              actionId: def.id,
              definition: def,
              chord,
              digitIndex: idx,
              isCustomOverride,
              isSecondaryDefault: false,
            })
          })
        }
      } else if (isRegisterableChord(primary)) {
        list.push({
          actionId: def.id,
          definition: def,
          chord: primary,
          isCustomOverride,
          isSecondaryDefault: false,
        })
      }
    }
    const secondaries = !isCustomOverride ? def.secondaryBindings?.[platform] : undefined
    if (secondaries) {
      for (const secondary of secondaries) {
        if (!isRegisterableChord(secondary)) continue
        list.push({
          actionId: def.id,
          definition: def,
          chord: secondary,
          isCustomOverride: false,
          isSecondaryDefault: true,
        })
      }
    }
  }
  return list
}

export class KeybindingsEngine {
  private settings: KeybindingsSettings = DEFAULT_KEYBINDINGS_SETTINGS
  private platform: KeybindingPlatform
  private candidates: readonly CompiledBindingCandidate[]
  private nextRegistrationId = 1
  private readonly handlers = new Map<KeybindingActionId, RegisteredHandlerEntry[]>()
  private recordingCount = 0
  private attachedWindow: Window | null = null
  private readonly handledEvents = new WeakSet<KeyboardEvent>()

  constructor(
    platform: KeybindingPlatform = 'mac',
    initialSettings = DEFAULT_KEYBINDINGS_SETTINGS,
  ) {
    this.platform = platform
    this.settings = initialSettings
    this.candidates = compileCandidates(initialSettings, platform)
  }

  getSettings(): KeybindingsSettings {
    return this.settings
  }

  getPlatform(): KeybindingPlatform {
    return this.platform
  }

  getTerminalShortcutPolicy(): TerminalShortcutPolicy {
    return this.settings.terminalShortcutPolicy
  }

  configure(nextSettings: KeybindingsSettings, nextPlatform: KeybindingPlatform): void {
    if (this.settings === nextSettings && this.platform === nextPlatform) return
    this.settings = nextSettings
    this.platform = nextPlatform
    this.candidates = compileCandidates(nextSettings, nextPlatform)
  }

  setPlatform(nextPlatform: KeybindingPlatform): void {
    if (this.platform === nextPlatform) return
    this.platform = nextPlatform
    this.candidates = compileCandidates(this.settings, nextPlatform)
  }

  beginRecording(): () => void {
    this.recordingCount += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      this.recordingCount = Math.max(0, this.recordingCount - 1)
    }
  }

  isRecording(): boolean {
    return this.recordingCount > 0
  }

  attach(win: Window): () => void {
    if (this.attachedWindow === win) {
      return () => this.detach(win)
    }
    this.detach()
    this.attachedWindow = win
    win.addEventListener('keydown', this.handleWindowCaptureKeyDown, true)
    win.addEventListener('keydown', this.handleWindowKeyDown)
    return () => this.detach(win)
  }

  detach(win?: Window): void {
    if (!this.attachedWindow) return
    if (win && this.attachedWindow !== win) return
    this.attachedWindow.removeEventListener('keydown', this.handleWindowCaptureKeyDown, true)
    this.attachedWindow.removeEventListener('keydown', this.handleWindowKeyDown)
    this.attachedWindow = null
  }

  totalRegisteredHandlers(): number {
    let total = 0
    for (const entries of this.handlers.values()) total += entries.length
    return total
  }

  register(
    actionId: KeybindingActionId,
    handler: KeybindingHandler,
    options?: KeybindingRegistrationOptions,
  ): () => void {
    const entry: RegisteredHandlerEntry = {
      id: this.nextRegistrationId++,
      actionId,
      handler,
      enabled: options?.enabled ?? true,
      priority: options?.priority ?? 0,
      scopeRef: options?.scopeRef,
      when: options?.when,
      modalPolicy: options?.modalPolicy ?? 'none',
    }
    const list = this.handlers.get(actionId) ?? []
    list.push(entry)
    this.handlers.set(actionId, list)
    return () => {
      const current = this.handlers.get(actionId)
      if (!current) return
      const next = current.filter((item) => item.id !== entry.id)
      if (next.length === 0) this.handlers.delete(actionId)
      else this.handlers.set(actionId, next)
    }
  }

  decideXtermKeyEvent(event: KeyboardEvent): 'pty' | 'intercept' | 'clear' {
    if (event.type !== 'keydown') return 'pty'
    if (this.isRecording()) return 'intercept'
    if (this.isHygieneBlocked(event)) return 'pty'
    if (isProtectedTerminalBareCtrlLetter(event)) return 'pty'

    const winner = this.resolveWinningMatch(event, true)
    if (!winner) return 'pty'
    if (event.repeat && !winner.candidate.definition.repeatable) return 'intercept'
    if (winner.candidate.actionId === 'terminal.clear') return 'clear'
    return 'intercept'
  }

  /**
   * Intercepts active Pact shortcuts on Monaco editor input surfaces (.inputarea / .native-edit-context)
   * before Monaco's internal findController (Mod+Alt+C) or wordHighlighter (F7) calls stopPropagation().
   */
  readonly handleWindowCaptureKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || this.isRecording() || this.isHygieneBlocked(event)) return
    const targetEl = event.target instanceof HTMLElement ? event.target : null
    if (!targetEl || !isMonacoEditorInput(targetEl)) return

    const winner = this.resolveWinningMatch(event, false)
    if (!winner) return

    this.handledEvents.add(event)
    if (event.repeat && !winner.candidate.definition.repeatable) {
      event.preventDefault()
      event.stopPropagation()
      return
    }

    const handled = winner.entry.handler({
      event,
      actionId: winner.candidate.actionId,
      digitIndex: winner.candidate.digitIndex,
    })
    if (handled !== false) {
      event.preventDefault()
      event.stopPropagation()
    } else {
      this.handledEvents.delete(event)
    }
  }

  readonly handleWindowKeyDown = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      this.handledEvents.has(event) ||
      this.isRecording() ||
      this.isHygieneBlocked(event)
    ) {
      return
    }
    const targetEl = event.target instanceof HTMLElement ? event.target : null
    const inXterm = Boolean(targetEl && isXtermInputTarget(targetEl))

    if (inXterm && isProtectedTerminalBareCtrlLetter(event)) {
      return
    }

    const winner = this.resolveWinningMatch(event, inXterm)
    if (!winner) return

    if (event.repeat && !winner.candidate.definition.repeatable) {
      event.preventDefault()
      return
    }

    const handled = winner.entry.handler({
      event,
      actionId: winner.candidate.actionId,
      digitIndex: winner.candidate.digitIndex,
    })
    if (handled !== false) {
      event.preventDefault()
    }
  }

  private isHygieneBlocked(event: KeyboardEvent): boolean {
    if (event.isComposing || event.keyCode === 229) return true
    if (event.key === 'Dead' || event.key === 'Process') return true
    if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) {
      return true
    }
    return false
  }

  private matchesEvent(event: KeyboardEvent, chord: HotkeyChord): boolean {
    if (matchesKeyboardEvent(event, chord, this.platform)) return true
    const punctMap: Readonly<Record<string, string>> = PUNCTUATION_CODE_MAP
    const mappedPunct = punctMap[event.code || '']
    if (
      mappedPunct &&
      (!event.key || event.key === 'Unidentified') &&
      typeof KeyboardEvent === 'function'
    ) {
      const synthetic = new KeyboardEvent('keydown', {
        key: mappedPunct,
        code: event.code,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
      })
      return matchesKeyboardEvent(synthetic, chord, this.platform)
    }
    return false
  }

  private resolveWinningMatch(
    event: KeyboardEvent,
    inXterm: boolean,
  ): { candidate: CompiledBindingCandidate; entry: RegisteredHandlerEntry } | null {
    const doc =
      (event.target instanceof Node ? event.target.ownerDocument : null) ??
      (typeof document !== 'undefined' ? document : null)
    const targetEl = event.target instanceof HTMLElement ? event.target : null
    const focusTarget =
      targetEl ?? (doc?.activeElement instanceof HTMLElement ? doc.activeElement : null)
    const inTerminalRegion =
      inXterm ||
      Boolean(targetEl && isTerminalTarget(targetEl)) ||
      (doc?.activeElement instanceof HTMLElement && isTerminalTarget(doc.activeElement))
    const inComposer = Boolean(focusTarget && isComposerInputTarget(focusTarget))
    const inEditable = Boolean(targetEl && isEditableTextTarget(targetEl))
    const policy = this.settings.terminalShortcutPolicy

    let best:
      | {
          candidate: CompiledBindingCandidate
          entry: RegisteredHandlerEntry
          score: number
        }
      | undefined

    for (const candidate of this.candidates) {
      const def = candidate.definition
      if (def.scope === 'terminal' && !inTerminalRegion && def.id !== 'terminal.new') {
        continue
      }
      if (def.scope === 'composer' && !inComposer) continue
      if (inTerminalRegion && def.id === 'preview.closeTab') continue

      if (inXterm) {
        if (def.scope !== 'terminal' && !def.allowInTerminal) continue
        if (
          policy === 'terminal-first' &&
          def.scope !== 'terminal' &&
          def.id !== 'terminal.toggle' &&
          def.id !== 'app.openShortcuts' &&
          !(def.id === 'search.toggle' && !candidate.isCustomOverride && event.shiftKey)
        ) {
          continue
        }
      } else if (inEditable) {
        if (inComposer) {
          if (def.scope !== 'composer' && !def.allowInTextField) continue
        } else if (!def.allowInTextField) {
          continue
        }
      }

      if (!this.matchesEvent(event, candidate.chord)) continue

      const entry = this.findActiveHandler(def.id, def.scope, doc, focusTarget, event)
      if (!entry) continue

      let score = entry.priority * 100 + SCOPE_TIER[def.scope]
      if (inTerminalRegion && def.id === 'terminal.clear') {
        score += policy === 'terminal-first' || candidate.isCustomOverride ? 500 : -45
      }
      if (candidate.isSecondaryDefault) score -= 1

      if (!best || score > best.score) {
        best = { candidate, entry, score }
      }
    }

    return best ? { candidate: best.candidate, entry: best.entry } : null
  }

  private findActiveHandler(
    actionId: KeybindingActionId,
    scope: KeybindingScope,
    doc: Document | null,
    focusTarget: HTMLElement | null,
    event: KeyboardEvent,
  ): RegisteredHandlerEntry | null {
    const entries = this.handlers.get(actionId)
    if (!entries || entries.length === 0) return null

    const focusInComposer = Boolean(
      focusTarget &&
      (isComposerInputTarget(focusTarget) ||
        focusTarget.closest('.pact-conversation-input-dock, .pact-composer-island')),
    )
    const requireComposerContainment =
      scope === 'composer' ||
      (focusInComposer && actionId.startsWith('composer.') && actionId !== 'composer.focus')

    let winner: RegisteredHandlerEntry | null = null
    let winnerContainsFocus = false
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!
      if (!entry.enabled) continue
      if (entry.when && !entry.when(event)) continue
      const scopeElement = entry.scopeRef?.current ?? null
      if (scopeElement) {
        if (!scopeElement.isConnected) continue
        if (scopeElement.closest('[inert], [hidden], [aria-hidden="true"]')) continue
      }
      const containsFocus = Boolean(
        scopeElement && focusTarget && scopeElement.contains(focusTarget),
      )
      if (requireComposerContainment && !containsFocus) {
        continue
      }
      if (doc && entry.modalPolicy !== 'always') {
        const modal = findBlockingModalDialog(entry.modalPolicy === 'search-exceptions', doc)
        if (modal && (!scopeElement || !modal.contains(scopeElement))) {
          continue
        }
      }
      if (
        !winner ||
        (containsFocus && !winnerContainsFocus) ||
        (containsFocus === winnerContainsFocus && entry.priority > winner.priority)
      ) {
        winner = entry
        winnerContainsFocus = containsFocus
      }
    }
    return winner
  }
}

let activeTerminalKeybindingsEngine: KeybindingsEngine | null = null

export function setActiveTerminalKeybindingsEngine(engine: KeybindingsEngine | null): void {
  activeTerminalKeybindingsEngine = engine
}

export function getActiveTerminalKeybindingsEngine(): KeybindingsEngine | null {
  return activeTerminalKeybindingsEngine
}
