export const enFoundationCatalog = {
  // Language settings & switchers
  'settings.nav.default_session': 'Default session',
  'settings.nav.general': 'General',
  'settings.nav.appearance': 'Appearance',
  'settings.nav.about_updates': 'About & updates',
  'settings.general.title': 'General',
  'settings.general.language.title': 'Language',
  'settings.general.language.description': 'Choose the display language for Pact.',
  'settings.general.language.follow_system': 'Follow system',
  'settings.general.language.follow_system_resolved': 'Currently {language}',
  'settings.general.language.reconcile_prompt':
    'Couldn’t confirm the saved language. Check saved settings before changing it.',
  'settings.general.language.reconcile_action': 'Check saved language',
  'settings.general.language.retry_action': 'Retry',

  // Canonical placeholder defaults
  'placeholder.session': 'New session',
  'placeholder.side_chat': 'New side chat',
  'placeholder.terminal': 'Terminal {index}',

  // Locale controller / repository structured errors
  'locale.error.unavailable': 'Language settings are temporarily unavailable.',
  'locale.error.conflict': 'Language settings changed elsewhere (revision {revision}). Try again.',
  'locale.error.uncertain': 'Couldn’t confirm the language change. Reading saved settings.',
  'locale.error.invalid': 'Language update is invalid.',

  // Canonical collaboration notices (classified via @pact/contracts/collaboration-notices)
  'collaboration.notice.plan_sync_failed':
    'The latest plan has not been synced to Pact. Restore its saved native source before continuing.',
  'collaboration.notice.effects_unavailable':
    'Background changes from the last turn didn’t finish saving.',
  'collaboration.notice.source_unavailable': 'Full response text isn’t available.',
  'collaboration.notice.turn_unconfirmed': 'Couldn’t confirm whether this turn finished.',
  'collaboration.notice.plan_sync_pending': 'The latest plan hasn’t finished syncing to Pact.',
  'collaboration.notice.plan_not_saved': 'The agent finished without saving a plan.',
  'collaboration.notice.review_verdict_conflict': 'The review returned conflicting results.',
  'collaboration.notice.review_incomplete': 'The review didn’t return a complete result.',
  'collaboration.notice.reply_unconfirmed': 'Couldn’t confirm your reply.',
  'collaboration.notice.newer_message_cancelled': 'A newer message was cancelled.',
  'collaboration.notice.input_withdrawn':
    'An input was withdrawn. Confirm the current scope before continuing collaboration.',
  'collaboration.notice.later_message_withdrawn':
    'A later message was withdrawn. Check the previous reply and send a follow-up if its input still needs confirmation.',
  'collaboration.notice.paused_user_message':
    'Automatic collaboration is paused. Your message will be answered next.',
  'collaboration.notice.paused': 'Collaboration is paused. Continue when ready.',
  'collaboration.notice.question_next': 'Your question will be answered next.',
  'collaboration.notice.message_before_continue':
    'Your message will be answered before collaboration continues.',
  'collaboration.notice.check_original_question': 'Check the original question before continuing.',
  'collaboration.notice.question_incomplete': 'The question did not complete.',
  'collaboration.notice.question_sources_incomplete':
    'The question did not complete with its original sources.',
  'collaboration.notice.delegation_role_changed':
    'The requested role changed before delegation started. Continue planning when ready.',
  'collaboration.notice.workspace_undone_after_review':
    'Workspace files were undone after the last code review. Review code again before continuing.',
  'collaboration.notice.workspace_restored_after_review':
    'Workspace files were restored after the last code review. Review code again before continuing.',
  'collaboration.notice.workspace_undone_after_accepted_review':
    'Workspace files were undone after the last accepted code review. Review code again before treating these changes as accepted.',
  'collaboration.notice.workspace_restored_after_accepted_review':
    'Workspace files were restored after the last accepted code review. Review code again before treating these changes as accepted.',
  'collaboration.notice.could_not_continue': 'Collaboration could not continue.',

  // Canonical workspace archive messages (classified via @pact/contracts/workspace-archive)
  'archive.blocked.too_many_active_tasks':
    'More than 5 tasks are active across this Session and its side chats. Wait for tasks to finish before archiving. Nothing was stopped.',
  'archive.blocked.unsupported_active_work':
    'Wait for active agent work (recovery, fork, rebuild, background tasks, or unconfirmed endings) to finish before archiving. Nothing was stopped.',
  'archive.blocked.worktree_busy':
    'Wait for active worktree Git operations to finish before archiving. Nothing was stopped.',
  'archive.blocked.terminals_running':
    'Close running project terminals before archiving this project. Nothing was stopped.',
  'archive.receipt.interrupted_on_close':
    'Pact closed before this archive finished. It has not been resumed. Check the remaining native work.',
  'archive.receipt.remaining_work_ended':
    'The remaining work has ended. Nothing was archived; review the item again to archive it.',
  'archive.receipt.nothing_archived': 'Nothing was archived.',
  'archive.error.receipt_save_failed':
    'The archive result could not be saved. Check this operation after restarting Pact; it will not automatically repeat.',
} as const

export type FoundationCatalog = typeof enFoundationCatalog
export type FoundationCatalogKey = keyof FoundationCatalog
