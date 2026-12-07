export const enNativeCatalog = {
  // Application Menu
  'native.menu.check_for_updates': 'Check for Updates…',
  'native.menu.edit': 'Edit',
  'native.menu.undo': 'Undo',
  'native.menu.redo': 'Redo',
  'native.menu.cut': 'Cut',
  'native.menu.copy': 'Copy',
  'native.menu.paste': 'Paste',
  'native.menu.select_all': 'Select All',
  'native.menu.view': 'View',
  'native.menu.window': 'Window',
  'native.menu.diagnostics': 'Diagnostics',
  'native.menu.debug_logging_30m': 'Debug logging (30 minutes)',
  'native.menu.open_logs_folder': 'Open logs folder',

  // Tray / Dock / JumpList / Overlay
  'native.presence.group.attention': 'Needs attention',
  'native.presence.group.running': 'Running',
  'native.presence.group.recent': 'Recent',
  'native.presence.open_app': 'Open {appName}',
  'native.presence.quit_app': 'Quit {appName}',
  'native.presence.more_attention': {
    one: '{count} more session needs attention…',
    other: '{count} more sessions need attention…',
  },
  'native.presence.tooltip.attention': {
    one: '{appName} — {count} session needs attention',
    other: '{appName} — {count} sessions need attention',
  },
  'native.presence.tooltip.running': {
    one: '{appName} — {count} session running',
    other: '{appName} — {count} sessions running',
  },
  'native.presence.overlay.attention': {
    one: '{count} session needs attention',
    other: '{count} sessions need attention',
  },

  // Privacy-strict background OS notifications (never include session/project titles)
  'native.notification.needs_input.title': '{appName}',
  'native.notification.needs_input.body': 'An agent needs your input.',
  'native.notification.needs_input.body_agent': '{agent} needs your input.',
  'native.notification.failure.title': '{appName}',
  'native.notification.failure.body': 'An agent task needs attention.',
  'native.notification.failure.body_agent': '{agent} needs attention.',
  'native.notification.completed.title': '{appName}',
  'native.notification.completed.body': 'An agent finished its reply.',
  'native.notification.completed.body_agent': '{agent} finished its reply.',

  // Native dialogs & file pickers
  'native.dialog.startup_failed.title': '{productName} couldn’t start',
  'native.dialog.startup_failed.runtime':
    'Pact couldn’t start its background service. Quit and check your data folder before trying again.',
  'native.dialog.startup_failed.database_in_use':
    'Another Pact process is using this data. Close that process before opening this copy.',
  'native.dialog.startup_failed.database_incompatible_newer':
    'This version of Pact can’t open your existing data. Try opening it with a newer version of Pact.',
  'native.dialog.startup_failed.database_incompatible':
    'This version of Pact can’t open your existing data.',
  'native.dialog.startup_failed.database_backup_failed':
    'Pact couldn’t create a backup before upgrading your data. Check free disk space and folder permissions.',
  'native.dialog.startup_failed.database_migration_failed':
    'Pact couldn’t upgrade your data. Your existing data and backup are safe.',
  'native.dialog.startup_failed.database_storage_failed':
    'Pact couldn’t open its data folder. Check that the folder exists and is accessible.',
  'native.dialog.startup_failed.detail_partial_backup':
    'Your original data is safe. An incomplete backup file was kept separately and should not replace it.',
  'native.dialog.startup_failed.detail_backup':
    'Your data and a recovery backup were kept safe. Open the data folder to find them.',
  'native.dialog.startup_failed.detail_safe':
    'Your data is safe. Pact will quit without changing or clearing it.',
  'native.dialog.startup_failed.open_data_folder': 'Open data folder',
  'native.dialog.startup_failed.quit': 'Quit',
  'native.dialog.terminal_cleanup.message':
    'Background terminal cleanup could not be recorded cleanly.',
  'native.dialog.terminal_cleanup.detail':
    'Some terminal processes may still need manual inspection after Pact exits.',
  'native.dialog.close': 'Close',
  'native.dialog.choose_project_folder': 'Choose project folder',
  'native.dialog.choose_cli_executable': 'Choose {agent} CLI executable',
  'native.dialog.choose_images': 'Attach images',

  // Placeholder defaults used in native menus when paired placeholder marker is set
  'native.placeholder.session': 'New session',
  'native.placeholder.side_chat': 'New side chat',
} as const

export type NativeCatalog = typeof enNativeCatalog
export type NativeCatalogKey = keyof NativeCatalog
