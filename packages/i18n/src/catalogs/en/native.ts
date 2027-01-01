export const enNativeCatalog = {
  // Application Menu
  'native.menu.check_for_updates': 'Check for Updates…',
  'native.menu.settings': 'Settings…',
  'native.menu.close_window': 'Close Window',
  'native.menu.undo': 'Undo',
  'native.menu.redo': 'Redo',
  'native.menu.diagnostics': 'Diagnostics',
  'native.menu.debug_logging_30m': 'Debug logging (30 minutes)',
  'native.menu.open_logs_folder': 'Open log folder',
  'native.menu.capture_snapshot': 'Capture incident snapshot…',
  'native.menu.open_snapshots_folder': 'Open snapshots folder',

  // Tray / Dock / JumpList / Overlay
  'native.presence.group.attention': 'Needs attention',
  'native.presence.group.running': 'Running',
  'native.presence.group.recent': 'Recent sessions',
  'native.presence.exiting': 'Pact is exiting…',
  'native.presence.unavailable': 'Session status is unavailable',
  'native.presence.loading': 'Loading sessions…',
  'native.presence.empty': 'No recently opened sessions',
  'native.presence.view_all': 'View all in Pact…',
  'native.presence.show_app': 'Show {appName}',
  'native.presence.exit': 'Exit',
  'native.presence.state.starting': 'Starting · ',
  'native.presence.state.approval': 'Approval needed · ',
  'native.presence.state.input': 'Input needed · ',
  'native.presence.state.recovery': 'Recovery · ',
  'native.presence.tooltip.exiting': '{appName}\nExiting…',
  'native.presence.tooltip.summary': {
    one: '{appName}\n{running} running · {attention} needs attention',
    other: '{appName}\n{running} running · {attention} need attention',
  },
  'native.presence.overlay.unread': {
    one: '{count} unread Session notification',
    other: '{count} unread Session notifications',
  },
  'native.presence.overlay.unread_overflow': '99+ unread Session notifications',
  'native.presence.jumplist.open': 'Open {title}',

  // Privacy-strict background OS notifications (never include session/project titles)
  'native.notification.needs_input.body': '{agent} needs your input',
  'native.notification.failure.body': '{agent} could not finish',
  'native.notification.completed.body': '{agent} finished a reply',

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
  'native.dialog.startup_retry.message': 'Pact couldn’t load your window settings.',
  'native.dialog.startup_retry.detail_running':
    'Your saved settings are intact. Click Retry to wait for the background service and try again.',
  'native.dialog.startup_retry.detail_stopped':
    'The background service has stopped. Your saved settings are intact—exit Pact and open it again.',
  'native.dialog.retry': 'Retry',
  'native.dialog.exit_pact': 'Exit Pact',
  'native.dialog.cancel': 'Cancel',
  'native.dialog.ok': 'OK',
  'native.dialog.close': 'Close',
  'native.dialog.closing.title': 'Pact is still closing',
  'native.dialog.closing.message': 'Pact is waiting for background tasks to exit.',
  'native.dialog.closing.detail':
    'Cleanup is still finishing. Pact will close automatically when done.',
  'native.dialog.fallback_quit.title': 'Exit Pact?',
  'native.dialog.fallback_quit.message': 'Exiting Pact may interrupt active tasks.',
  'native.dialog.fallback_quit.active_items': 'Active items: {count}',
  'native.dialog.fallback_quit.default_detail':
    'The Pact interface is unavailable. Saved conversations and files remain on your device.',
  'native.dialog.terminal_cleanup.message':
    'Background terminal cleanup could not be recorded cleanly.',
  'native.dialog.terminal_cleanup.detail':
    'Some terminal processes may still need manual inspection after Pact exits.',
  'native.dialog.add_project.title': 'Add a project',
  'native.dialog.add_project.button': 'Add project',
  'native.dialog.choose_cli_executable': 'Choose {agent} executable',
  'native.dialog.choose_cli.filter': 'Executable',
  'native.dialog.choose_images': 'Add images',
  'native.dialog.choose_images.filter': 'Images',
  'native.dialog.choose_skill_folder.title': 'Choose a skill folder',
  'native.dialog.choose_skill_folder.button': 'Inspect folder',
  'native.dialog.open_link_failed.title': 'Could not open link',
  'native.dialog.open_link_failed.body': 'Try opening the link in your browser.',

  // Placeholder defaults used in native menus when paired placeholder marker is set
  'native.placeholder.session': 'New session',
  'native.placeholder.side_chat': 'New side chat',
} as const

export type NativeCatalog = typeof enNativeCatalog
export type NativeCatalogKey = keyof NativeCatalog
