export const enShortcutsCatalog = {
  'shortcuts.title': 'Shortcuts',
  'shortcuts.subtitle':
    'Click any shortcut to record a new key combination. Changes save and apply immediately.',
  'shortcuts.loading': 'Loading keyboard shortcuts…',
  'shortcuts.load_error': 'Couldn’t load keyboard shortcuts.',
  'shortcuts.save_error': 'Couldn’t save shortcut change. Try again.',
  'shortcuts.save_conflict_reloaded':
    'Shortcuts were updated in another window. Latest settings have been loaded.',
  'shortcuts.save_newer_version':
    'These shortcuts were saved by a newer version of Pact and cannot be overwritten.',
  'shortcuts.restore_defaults': 'Restore defaults',
  'shortcuts.web_notice':
    'Browser tabs reserve some system shortcuts (such as {examples}). Rebind affected actions to Alt or Shift combinations if your browser intercepts them.',

  // Terminal policy bar
  'shortcuts.terminal_policy.label': 'Shortcuts in terminal',
  'shortcuts.terminal_policy.description':
    'Choose whether Pact shortcuts or shell keystrokes win when the terminal is focused.',
  'shortcuts.terminal_policy.pact_first': 'Pact first',
  'shortcuts.terminal_policy.terminal_first': 'Terminal first',

  // Search & filter
  'shortcuts.search.placeholder': 'Filter actions or keys…',
  'shortcuts.search.aria': 'Filter keyboard shortcuts',
  'shortcuts.search.clear_aria': 'Clear shortcut filter',
  'shortcuts.filter.modified': 'Modified',
  'shortcuts.filter.modified_count': 'Modified ({count})',
  'shortcuts.empty.no_matches': 'No shortcuts match “{query}”.',
  'shortcuts.empty.no_modified': 'All shortcuts are using their default bindings.',

  // Row & recorder interactions
  'shortcuts.row.unassigned': 'Unassigned',
  'shortcuts.row.modified_aria': 'Customized shortcut',
  'shortcuts.row.record_aria': 'Change shortcut for {action} (currently {shortcut})',
  'shortcuts.row.record_unassigned_aria': 'Assign shortcut for {action}',
  'shortcuts.row.recording_prompt': 'Press keys…',
  'shortcuts.row.recording_range_prompt': 'Press modifier + 1–9…',
  'shortcuts.row.recording_hint': '⌫ clear · Esc',
  'shortcuts.row.reset_aria': 'Reset {action} to default ({shortcut})',
  'shortcuts.row.reset_unassigned_aria': 'Reset {action} to unassigned',
  'shortcuts.row.reset_tooltip': 'Reset to default',
  'shortcuts.row.web_reserved_hint': 'May be intercepted by browser',

  // Rejections & conflict resolution
  'shortcuts.reject.modifier_only': 'Include a non-modifier key.',
  'shortcuts.reject.reserved_system': '{shortcut} is reserved by the system.',
  'shortcuts.reject.reserved_telemetry': '{shortcut} is used by Local diagnostic snapshot.',
  'shortcuts.reject.range_requires_modifier': 'Hold Cmd, Ctrl, or Alt with a number key 1–9.',
  'shortcuts.reject.invalid': 'That key combination cannot be bound.',
  'shortcuts.conflict.message': '{shortcut} is already assigned to “{existing}”.',
  'shortcuts.conflict.replace': 'Replace',
  'shortcuts.conflict.cancel': 'Cancel',

  // Categories
  'shortcuts.category.workspace': 'Workspace',
  'shortcuts.category.sessions': 'Sessions',
  'shortcuts.category.composer': 'Chat & Composer',
  'shortcuts.category.panels': 'Panels & Editor',
  'shortcuts.category.terminal': 'Terminal & Scripts',
  'shortcuts.category.diff': 'Diff, Preview & Code Lens',
  'shortcuts.category.appearance': 'Appearance',

  // Actions — Workspace
  'shortcuts.action.search_toggle': 'Search workspace',
  'shortcuts.action.app_open_settings': 'Open settings',
  'shortcuts.action.app_open_shortcuts': 'Open keyboard shortcuts',
  'shortcuts.action.navigation_toggle_sidebar': 'Toggle left sidebar',
  'shortcuts.action.inspector_toggle': 'Toggle right context panel',
  'shortcuts.action.inspector_toggle_expand': 'Expand or restore context panel',
  'shortcuts.action.workspace_focus_next': 'Focus next workspace region',

  // Actions — Sessions
  'shortcuts.action.session_new': 'New session',
  'shortcuts.action.session_new_with_options': 'New session with options…',
  'shortcuts.action.session_previous': 'Previous session',
  'shortcuts.action.session_next': 'Next session',
  'shortcuts.action.session_select_by_index': 'Switch to session 1–9',
  'shortcuts.action.session_toggle_pin': 'Pin or unpin session',
  'shortcuts.action.session_rename': 'Rename session',
  'shortcuts.action.session_archive': 'Archive session',

  // Actions — Chat & Composer
  'shortcuts.action.composer_focus': 'Focus message composer',
  'shortcuts.action.conversation_add_comment': 'Comment on selected message',
  'shortcuts.action.composer_stop_run': 'Stop active agent run',
  'shortcuts.action.composer_steer_queued': 'Steer active run with queued message',
  'shortcuts.action.composer_edit_queued': 'Edit last queued message',
  'shortcuts.action.composer_open_model_roster': 'Open model & role picker',
  'shortcuts.action.composer_open_permissions': 'Open permission mode menu',
  'shortcuts.action.composer_open_workspace_menu': 'Open workspace & worktree menu',
  'shortcuts.action.conversation_jump_to_latest': 'Jump to latest message',

  // Actions — Panels & Editor
  'shortcuts.action.inspector_plan': 'Toggle Plan panel',
  'shortcuts.action.inspector_changes': 'Toggle Changes panel',
  'shortcuts.action.inspector_file': 'Toggle File preview panel',
  'shortcuts.action.inspector_side_chats': 'Toggle Side chats panel',
  'shortcuts.action.side_chat_new': 'New side chat',
  'shortcuts.action.inspector_session_settings': 'Toggle Session settings panel',
  'shortcuts.action.code_lens_toggle': 'Open or close Code Lens',
  'shortcuts.action.editor_open_preferred': 'Open in external editor',

  // Actions — Terminal & Scripts
  'shortcuts.action.terminal_toggle': 'Toggle terminal panel',
  'shortcuts.action.terminal_new': 'New terminal tab',
  'shortcuts.action.terminal_close': 'Close active terminal tab',
  'shortcuts.action.terminal_previous_tab': 'Previous terminal tab',
  'shortcuts.action.terminal_next_tab': 'Next terminal tab',
  'shortcuts.action.terminal_toggle_maximize': 'Maximize or restore terminal',
  'shortcuts.action.terminal_clear': 'Clear terminal output',
  'shortcuts.action.terminal_open_scripts_menu': 'Open project scripts menu',
  'shortcuts.action.terminal_run_primary_script': 'Run primary project script',

  // Actions — Diff, Preview & Code Lens
  'shortcuts.action.preview_close_tab': 'Close active preview or Code Lens tab',
  'shortcuts.action.preview_toggle_html_expand': 'Expand or restore HTML preview',
  'shortcuts.action.diff_previous_file': 'Previous changed file',
  'shortcuts.action.diff_next_file': 'Next changed file',
  'shortcuts.action.diff_previous_hunk': 'Previous diff change',
  'shortcuts.action.diff_next_hunk': 'Next diff change',
  'shortcuts.action.diff_add_comment': 'Add comment on selection',
  'shortcuts.action.code_lens_quick_open': 'Quick open file in Code Lens',
  'shortcuts.action.code_lens_go_to_symbol': 'Go to symbol in file',
  'shortcuts.action.code_lens_go_to_workspace_symbol': 'Go to symbol in workspace',
  'shortcuts.action.code_lens_go_to_line': 'Go to line in Code Lens',
  'shortcuts.action.code_lens_search_in_project': 'Search in project (Code Lens)',
  'shortcuts.action.code_lens_navigate_back': 'Navigate back in Code Lens',
  'shortcuts.action.code_lens_navigate_forward': 'Navigate forward in Code Lens',

  // Actions — Appearance
  'shortcuts.action.appearance_increase_text_size': 'Increase text size',
  'shortcuts.action.appearance_decrease_text_size': 'Decrease text size',
  'shortcuts.action.appearance_reset_text_size': 'Reset text size',
} as const

export type ShortcutsCatalog = typeof enShortcutsCatalog
