import type { KeybindingActionId } from '@pact/contracts'
import type { PactRendererCatalogKey } from '@pact/i18n/renderer'

export type KeybindingPlatform = 'mac' | 'windows' | 'linux'

export type KeybindingCategory =
  | 'workspace'
  | 'sessions'
  | 'composer'
  | 'panels'
  | 'terminal'
  | 'diff'
  | 'appearance'

export type KeybindingScope =
  | 'global'
  | 'workspace'
  | 'composer'
  | 'terminal'
  | 'diff'
  | 'preview'
  | 'codeLens'

export interface KeybindingCategoryDescriptor {
  readonly id: KeybindingCategory
  readonly labelKey: PactRendererCatalogKey
}

export const KEYBINDING_CATEGORIES: readonly KeybindingCategoryDescriptor[] = [
  { id: 'workspace', labelKey: 'shortcuts.category.workspace' },
  { id: 'sessions', labelKey: 'shortcuts.category.sessions' },
  { id: 'composer', labelKey: 'shortcuts.category.composer' },
  { id: 'panels', labelKey: 'shortcuts.category.panels' },
  { id: 'terminal', labelKey: 'shortcuts.category.terminal' },
  { id: 'diff', labelKey: 'shortcuts.category.diff' },
  { id: 'appearance', labelKey: 'shortcuts.category.appearance' },
] as const

export interface KeybindingDefinition {
  readonly id: KeybindingActionId
  readonly category: KeybindingCategory
  readonly scope: KeybindingScope
  readonly labelKey: PactRendererCatalogKey
  readonly defaultBindings: Readonly<Record<KeybindingPlatform, string | null>>
  /** Optional secondary chords active only when the action uses its default binding. */
  readonly secondaryBindings?: Readonly<Partial<Record<KeybindingPlatform, readonly string[]>>>
  readonly allowInTextField?: boolean
  readonly allowInTerminal?: boolean
  readonly repeatable?: boolean
  readonly desktopOnly?: boolean
  readonly webBrowserReserved?: boolean
}

function sameDefault(chord: string | null): Readonly<Record<KeybindingPlatform, string | null>> {
  return { mac: chord, windows: chord, linux: chord }
}

function sameSecondary(
  chords: readonly string[],
): Readonly<Record<KeybindingPlatform, readonly string[]>> {
  return { mac: chords, windows: chords, linux: chords }
}

export const KEYBINDING_DEFINITIONS: readonly KeybindingDefinition[] = [
  // 1. Workspace
  {
    id: 'search.toggle',
    category: 'workspace',
    scope: 'workspace',
    labelKey: 'shortcuts.action.search_toggle',
    defaultBindings: sameDefault('Mod+K'),
    secondaryBindings: sameSecondary(['Mod+Shift+K']),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'app.openSettings',
    category: 'workspace',
    scope: 'global',
    labelKey: 'shortcuts.action.app_open_settings',
    defaultBindings: sameDefault('Mod+,'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'app.openShortcuts',
    category: 'workspace',
    scope: 'global',
    labelKey: 'shortcuts.action.app_open_shortcuts',
    defaultBindings: sameDefault('Mod+/'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'navigation.toggleSidebar',
    category: 'workspace',
    scope: 'workspace',
    labelKey: 'shortcuts.action.navigation_toggle_sidebar',
    defaultBindings: sameDefault('Mod+B'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'inspector.toggle',
    category: 'workspace',
    scope: 'workspace',
    labelKey: 'shortcuts.action.inspector_toggle',
    defaultBindings: sameDefault('Mod+J'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'inspector.toggleExpand',
    category: 'workspace',
    scope: 'workspace',
    labelKey: 'shortcuts.action.inspector_toggle_expand',
    defaultBindings: sameDefault('Mod+Alt+E'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'workspace.focusNext',
    category: 'workspace',
    scope: 'workspace',
    labelKey: 'shortcuts.action.workspace_focus_next',
    defaultBindings: sameDefault('F6'),
    secondaryBindings: sameSecondary(['Mod+F6']),
    allowInTextField: true,
    allowInTerminal: true,
  },

  // 2. Sessions
  {
    id: 'session.new',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_new',
    defaultBindings: sameDefault('Mod+N'),
    allowInTextField: true,
    allowInTerminal: true,
    webBrowserReserved: true,
  },
  {
    id: 'session.newWithOptions',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_new_with_options',
    defaultBindings: sameDefault('Mod+Shift+N'),
    allowInTextField: true,
    allowInTerminal: true,
    webBrowserReserved: true,
  },
  {
    id: 'session.previous',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_previous',
    defaultBindings: sameDefault('Mod+Shift+['),
    allowInTextField: true,
    allowInTerminal: true,
    repeatable: true,
  },
  {
    id: 'session.next',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_next',
    defaultBindings: sameDefault('Mod+Shift+]'),
    allowInTextField: true,
    allowInTerminal: true,
    repeatable: true,
  },
  {
    id: 'session.selectByIndex',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_select_by_index',
    defaultBindings: sameDefault('Mod+1..9'),
    allowInTextField: true,
    allowInTerminal: true,
    webBrowserReserved: true,
  },
  {
    id: 'session.togglePin',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_toggle_pin',
    defaultBindings: sameDefault('Mod+Shift+P'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'session.rename',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_rename',
    defaultBindings: { mac: 'Mod+Alt+R', windows: 'F2', linux: 'F2' },
    secondaryBindings: { mac: ['F2'] },
  },
  {
    id: 'session.archive',
    category: 'sessions',
    scope: 'workspace',
    labelKey: 'shortcuts.action.session_archive',
    defaultBindings: sameDefault('Mod+Shift+Backspace'),
  },

  // 3. Chat & Composer
  {
    id: 'composer.focus',
    category: 'composer',
    scope: 'workspace',
    labelKey: 'shortcuts.action.composer_focus',
    defaultBindings: sameDefault('Mod+L'),
    allowInTextField: true,
    allowInTerminal: true,
    webBrowserReserved: true,
  },
  {
    id: 'conversation.addComment',
    category: 'composer',
    scope: 'workspace',
    labelKey: 'shortcuts.action.conversation_add_comment',
    defaultBindings: sameDefault('Mod+L'),
    webBrowserReserved: true,
  },
  {
    id: 'composer.stopRun',
    category: 'composer',
    scope: 'workspace',
    labelKey: 'shortcuts.action.composer_stop_run',
    defaultBindings: sameDefault('Mod+.'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'composer.steerQueued',
    category: 'composer',
    scope: 'composer',
    labelKey: 'shortcuts.action.composer_steer_queued',
    defaultBindings: sameDefault('Mod+Shift+Enter'),
    allowInTextField: true,
  },
  {
    id: 'composer.editQueued',
    category: 'composer',
    scope: 'composer',
    labelKey: 'shortcuts.action.composer_edit_queued',
    defaultBindings: sameDefault('Alt+ArrowUp'),
    allowInTextField: true,
  },
  {
    id: 'composer.openModelRoster',
    category: 'composer',
    scope: 'workspace',
    labelKey: 'shortcuts.action.composer_open_model_roster',
    defaultBindings: sameDefault('Mod+Shift+M'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'composer.openPermissions',
    category: 'composer',
    scope: 'workspace',
    labelKey: 'shortcuts.action.composer_open_permissions',
    defaultBindings: sameDefault('Mod+Shift+A'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'composer.openWorkspaceMenu',
    category: 'composer',
    scope: 'workspace',
    labelKey: 'shortcuts.action.composer_open_workspace_menu',
    defaultBindings: sameDefault('Mod+Shift+G'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'conversation.jumpToLatest',
    category: 'composer',
    scope: 'workspace',
    labelKey: 'shortcuts.action.conversation_jump_to_latest',
    defaultBindings: sameDefault('Mod+Shift+ArrowDown'),
  },

  // 4. Panels & External Editor
  {
    id: 'inspector.plan',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.inspector_plan',
    defaultBindings: sameDefault('Mod+Shift+U'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'inspector.changes',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.inspector_changes',
    defaultBindings: sameDefault('Mod+D'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'inspector.file',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.inspector_file',
    defaultBindings: sameDefault('Mod+Shift+V'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'inspector.sideChats',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.inspector_side_chats',
    defaultBindings: sameDefault('Mod+Shift+S'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'sideChat.new',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.side_chat_new',
    defaultBindings: sameDefault(null),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'inspector.sessionSettings',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.inspector_session_settings',
    defaultBindings: sameDefault('Mod+Shift+,'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'codeLens.toggle',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.code_lens_toggle',
    defaultBindings: sameDefault('Mod+Shift+E'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'editor.openPreferred',
    category: 'panels',
    scope: 'workspace',
    labelKey: 'shortcuts.action.editor_open_preferred',
    defaultBindings: sameDefault('Mod+O'),
    allowInTextField: true,
    allowInTerminal: true,
    desktopOnly: true,
  },

  // 5. Terminal & Scripts
  {
    id: 'terminal.toggle',
    category: 'terminal',
    scope: 'workspace',
    labelKey: 'shortcuts.action.terminal_toggle',
    defaultBindings: sameDefault('Control+`'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'terminal.new',
    category: 'terminal',
    scope: 'terminal',
    labelKey: 'shortcuts.action.terminal_new',
    defaultBindings: sameDefault('Control+Shift+`'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'terminal.close',
    category: 'terminal',
    scope: 'terminal',
    labelKey: 'shortcuts.action.terminal_close',
    defaultBindings: { mac: 'Mod+W', windows: 'Control+Shift+W', linux: 'Control+Shift+W' },
    allowInTerminal: true,
    webBrowserReserved: true,
  },
  {
    id: 'terminal.previousTab',
    category: 'terminal',
    scope: 'terminal',
    labelKey: 'shortcuts.action.terminal_previous_tab',
    defaultBindings: sameDefault('Control+PageUp'),
    allowInTerminal: true,
    repeatable: true,
  },
  {
    id: 'terminal.nextTab',
    category: 'terminal',
    scope: 'terminal',
    labelKey: 'shortcuts.action.terminal_next_tab',
    defaultBindings: sameDefault('Control+PageDown'),
    allowInTerminal: true,
    repeatable: true,
  },
  {
    id: 'terminal.toggleMaximize',
    category: 'terminal',
    scope: 'terminal',
    labelKey: 'shortcuts.action.terminal_toggle_maximize',
    defaultBindings: sameDefault(null),
    allowInTerminal: true,
  },
  {
    id: 'terminal.clear',
    category: 'terminal',
    scope: 'terminal',
    labelKey: 'shortcuts.action.terminal_clear',
    defaultBindings: { mac: 'Mod+K', windows: null, linux: null },
    allowInTerminal: true,
  },
  {
    id: 'terminal.openScriptsMenu',
    category: 'terminal',
    scope: 'workspace',
    labelKey: 'shortcuts.action.terminal_open_scripts_menu',
    defaultBindings: sameDefault('Mod+Shift+Y'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'terminal.runPrimaryScript',
    category: 'terminal',
    scope: 'workspace',
    labelKey: 'shortcuts.action.terminal_run_primary_script',
    defaultBindings: sameDefault(null),
    allowInTextField: true,
    allowInTerminal: true,
  },

  // 6. Diff, Preview & Code Lens
  {
    id: 'preview.closeTab',
    category: 'diff',
    scope: 'preview',
    labelKey: 'shortcuts.action.preview_close_tab',
    defaultBindings: sameDefault('Mod+W'),
    webBrowserReserved: true,
  },
  {
    id: 'preview.toggleHtmlExpand',
    category: 'diff',
    scope: 'preview',
    labelKey: 'shortcuts.action.preview_toggle_html_expand',
    defaultBindings: sameDefault('Mod+Shift+F'),
  },
  {
    id: 'diff.previousFile',
    category: 'diff',
    scope: 'diff',
    labelKey: 'shortcuts.action.diff_previous_file',
    defaultBindings: sameDefault('Alt+['),
    repeatable: true,
  },
  {
    id: 'diff.nextFile',
    category: 'diff',
    scope: 'diff',
    labelKey: 'shortcuts.action.diff_next_file',
    defaultBindings: sameDefault('Alt+]'),
    repeatable: true,
  },
  {
    id: 'diff.previousHunk',
    category: 'diff',
    scope: 'diff',
    labelKey: 'shortcuts.action.diff_previous_hunk',
    defaultBindings: sameDefault('Shift+F7'),
    secondaryBindings: sameSecondary(['Alt+ArrowUp']),
    repeatable: true,
  },
  {
    id: 'diff.nextHunk',
    category: 'diff',
    scope: 'diff',
    labelKey: 'shortcuts.action.diff_next_hunk',
    defaultBindings: sameDefault('F7'),
    secondaryBindings: sameSecondary(['Alt+ArrowDown']),
    repeatable: true,
  },
  {
    id: 'diff.addComment',
    category: 'diff',
    scope: 'diff',
    labelKey: 'shortcuts.action.diff_add_comment',
    defaultBindings: sameDefault('Mod+Alt+C'),
  },
  {
    id: 'codeLens.quickOpen',
    category: 'diff',
    scope: 'codeLens',
    labelKey: 'shortcuts.action.code_lens_quick_open',
    defaultBindings: sameDefault('Mod+P'),
  },
  {
    id: 'codeLens.goToSymbol',
    category: 'diff',
    scope: 'codeLens',
    labelKey: 'shortcuts.action.code_lens_go_to_symbol',
    defaultBindings: sameDefault('Mod+Shift+O'),
  },
  {
    id: 'codeLens.goToWorkspaceSymbol',
    category: 'diff',
    scope: 'codeLens',
    labelKey: 'shortcuts.action.code_lens_go_to_workspace_symbol',
    defaultBindings: sameDefault('Mod+T'),
    webBrowserReserved: true,
  },
  {
    id: 'codeLens.goToLine',
    category: 'diff',
    scope: 'codeLens',
    labelKey: 'shortcuts.action.code_lens_go_to_line',
    defaultBindings: sameDefault('Control+G'),
  },
  {
    id: 'codeLens.searchInProject',
    category: 'diff',
    scope: 'codeLens',
    labelKey: 'shortcuts.action.code_lens_search_in_project',
    defaultBindings: sameDefault('Mod+Shift+F'),
  },
  {
    id: 'codeLens.navigateBack',
    category: 'diff',
    scope: 'codeLens',
    labelKey: 'shortcuts.action.code_lens_navigate_back',
    defaultBindings: { mac: 'Control+-', windows: 'Alt+ArrowLeft', linux: 'Alt+ArrowLeft' },
  },
  {
    id: 'codeLens.navigateForward',
    category: 'diff',
    scope: 'codeLens',
    labelKey: 'shortcuts.action.code_lens_navigate_forward',
    defaultBindings: { mac: 'Control+Shift+-', windows: 'Alt+ArrowRight', linux: 'Alt+ArrowRight' },
  },

  // 7. Appearance
  {
    id: 'appearance.increaseTextSize',
    category: 'appearance',
    scope: 'global',
    labelKey: 'shortcuts.action.appearance_increase_text_size',
    defaultBindings: sameDefault('Mod+='),
    secondaryBindings: sameSecondary(['Mod+Shift+=']),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'appearance.decreaseTextSize',
    category: 'appearance',
    scope: 'global',
    labelKey: 'shortcuts.action.appearance_decrease_text_size',
    defaultBindings: sameDefault('Mod+-'),
    allowInTextField: true,
    allowInTerminal: true,
  },
  {
    id: 'appearance.resetTextSize',
    category: 'appearance',
    scope: 'global',
    labelKey: 'shortcuts.action.appearance_reset_text_size',
    defaultBindings: sameDefault('Mod+0'),
    allowInTextField: true,
    allowInTerminal: true,
  },
] as const

const KEYBINDING_DEFINITION_MAP = new Map<KeybindingActionId, KeybindingDefinition>(
  KEYBINDING_DEFINITIONS.map((def) => [def.id, def]),
)

export function getKeybindingDefinition(actionId: KeybindingActionId): KeybindingDefinition {
  const found = KEYBINDING_DEFINITION_MAP.get(actionId)
  if (!found) {
    throw new Error(`Unknown keybinding action id: ${actionId}`)
  }
  return found
}

const SCOPE_OVERLAP: Readonly<Record<KeybindingScope, ReadonlySet<KeybindingScope>>> = {
  global: new Set(['global', 'workspace', 'composer', 'terminal', 'diff', 'preview', 'codeLens']),
  workspace: new Set(['global', 'workspace', 'composer', 'diff', 'preview']),
  composer: new Set(['global', 'workspace', 'composer']),
  terminal: new Set(['global', 'terminal']),
  diff: new Set(['global', 'workspace', 'diff', 'codeLens']),
  preview: new Set(['global', 'workspace', 'preview']),
  codeLens: new Set(['global', 'diff', 'codeLens']),
}

export function doKeybindingScopesConflict(left: KeybindingScope, right: KeybindingScope): boolean {
  return SCOPE_OVERLAP[left].has(right)
}

export function resolveKeybindingPlatform(rawPlatform?: string): KeybindingPlatform {
  if (rawPlatform === 'darwin' || rawPlatform === 'mac') return 'mac'
  if (rawPlatform === 'win32' || rawPlatform === 'windows') return 'windows'
  if (rawPlatform === 'linux') return 'linux'
  if (typeof navigator !== 'undefined') {
    const hint = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
    if (/Mac|iPhone|iPad|iPod/iu.test(hint)) return 'mac'
    if (/Win/iu.test(hint)) return 'windows'
  }
  return 'linux'
}
