export const enFoundationCatalog = {
  // Canonical placeholder defaults
  'placeholder.session': 'New session',
  'placeholder.side_chat': 'New side chat',
  'placeholder.terminal': 'Terminal {index}',

  // Common actions
  'common.cancel': 'Cancel',
  'common.close': 'Close',
  'common.retry': 'Try again',
  'common.save': 'Save',
  'common.saving': 'Saving…',
  'common.saved': 'Saved',
  'common.not_saved': 'Not saved',
  'common.delete': 'Delete',
  'common.edit': 'Edit',
  'common.undo': 'Undo',
  'common.previous': 'Previous',
  'common.next': 'Next',
  'common.reset': 'Reset',
  'common.resetting': 'Resetting…',
  'common.checking': 'Checking…',
  'common.default': 'Default',
  'common.recommended': 'Recommended',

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
  'collaboration.notice.background_work_unconfirmed':
    'Previous background work could not be confirmed before continuing this workflow. Resume when ready.',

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

  // Local diagnostic snapshot capture (active only when local-telemetry.json is configured)
  'local_telemetry.title': 'Capture incident snapshot',
  'local_telemetry.subtitle':
    'Saves the current screenshot and local runtime context to your machine.',
  'local_telemetry.screenshots_label': 'Screenshots',
  'local_telemetry.screenshots_hint':
    'Auto-captured current window · Paste or add up to {max} more',
  'local_telemetry.auto_window_badge': 'Current window',
  'local_telemetry.add_screenshot': 'Add image',
  'local_telemetry.remove_screenshot': 'Remove image',
  'local_telemetry.screenshot_limit_reached': 'You can attach up to {max} additional screenshots.',
  'local_telemetry.screenshot_invalid': 'Only PNG, JPEG, or WebP images up to 10 MB are supported.',
  'local_telemetry.category_label': 'Category (optional)',
  'local_telemetry.category.multi_agent': 'Multi-agent scheduling',
  'local_telemetry.category.stability': 'Stability / stall',
  'local_telemetry.category.ui_ux': 'UI / interaction',
  'local_telemetry.category.performance': 'Performance / lag',
  'local_telemetry.note_label': 'What happened? (optional)',
  'local_telemetry.note_placeholder': 'Describe the anomaly or steps to reproduce…',
  'local_telemetry.privacy_summary':
    'Local only · Links full logs on demand · Structured metadata excludes chat bodies & credentials (click × on any screenshot to omit it)',
  'local_telemetry.save_only': 'Save snapshot',
  'local_telemetry.save_and_analyze': 'Save & analyze with {agent}',
  'local_telemetry.saving': 'Saving snapshot…',
  'local_telemetry.toast.saved': 'Snapshot saved ({count} screenshot(s)).',
  'local_telemetry.toast.analyzing':
    'Snapshot saved. {agent} is analyzing logs and repository in the background…',
  'local_telemetry.toast.analyzing_hint':
    'Closing this notice keeps analysis running in the background. View progress anytime in Settings → Local telemetry.',
  'local_telemetry.toast.queued': 'Snapshot saved and queued for background {agent} analysis…',
  'local_telemetry.toast.close_keep_background': 'Close & keep analyzing',
  'local_telemetry.toast.analysis_busy':
    'Snapshot saved. Another background analysis is already running.',
  'local_telemetry.toast.analysis_done': '{agent} analysis report is ready ({seconds}s).',
  'local_telemetry.toast.analysis_failed':
    'Snapshot saved, but background analysis did not finish.',
  'local_telemetry.toast.analysis_timeout': 'Snapshot saved, but background analysis timed out.',
  'local_telemetry.toast.open_folder': 'Open folder',
  'local_telemetry.toast.open_report': 'Open report',
  'local_telemetry.error.save_failed': 'Could not save incident snapshot.',
  'local_telemetry.error.expired':
    'This capture session expired. Trigger a fresh capture to try again.',
  'local_telemetry.error.quota_exceeded':
    'Snapshot exceeds the configured local storage limit (maxTotalMb). Remove an image or raise maxTotalMb.',
  'local_telemetry.analysis_error.repo_unavailable':
    'Configured analysis repository directory is unavailable or invalid.',
  'local_telemetry.analysis_error.cli_disabled': '{agent} CLI is disabled in Settings.',
  'local_telemetry.analysis_error.cli_not_ready':
    '{agent} CLI is not ready in Settings. Verify its status and try again.',
  'local_telemetry.analysis_error.cli_unavailable': '{agent} CLI readiness service is unavailable.',
  'local_telemetry.analysis_error.storage_budget_exceeded':
    'Analysis report would exceed the configured maxTotalMb storage budget. Base snapshot was kept.',
  'local_telemetry.analysis_error.output_too_large':
    '{agent} analysis output exceeded the 512 KiB report size limit.',
  'local_telemetry.analysis_error.invalid_output':
    '{agent} CLI returned an unrecognized or incomplete response.',
  'local_telemetry.analysis_error.spawn_failed': 'Could not start {agent} CLI.',
  'local_telemetry.analysis_error.cli_execution_failed': '{agent} CLI exited with an error.',
  'local_telemetry.analysis_error.queue_full':
    'Background analysis queue is full (up to 8 queued). Base snapshot was kept.',
  'local_telemetry.analysis_error.write_failed': 'Could not write analysis files to disk.',
  'local_telemetry.analysis_error.cancelled':
    'Background analysis was cancelled before completing.',
  'local_telemetry.analysis_error.timeout':
    'Background analysis stopped producing progress and timed out.',
  'local_telemetry.settings.title': 'Local telemetry',
  'local_telemetry.settings.diagnostics_unavailable_title': 'Local diagnostic logs unavailable',
  'local_telemetry.settings.subtitle':
    'Snapshots and diagnostic reports stay on your machine. Active background analyses keep running until completion without fixed wall-clock truncation.',
  'local_telemetry.settings.capture_button': 'Capture snapshot',
  'local_telemetry.settings.open_folder_button': 'Open snapshots folder',
  'local_telemetry.settings.section_tasks': 'Background analyses & recent snapshots',
  'local_telemetry.settings.empty': 'No incident snapshots captured yet.',
  'local_telemetry.settings.status.running': 'Analyzing…',
  'local_telemetry.settings.status.queued': 'Queued',
  'local_telemetry.settings.status.completed': 'Completed',
  'local_telemetry.settings.status.saved': 'Snapshot saved',
  'local_telemetry.settings.status.failed': 'Failed',
  'local_telemetry.settings.status.timeout': 'Timed out',
  'local_telemetry.settings.meta_running': 'Model {model} · Elapsed {seconds}s',
  'local_telemetry.settings.meta_running_unknown_model': 'Elapsed {seconds}s',
  'local_telemetry.settings.meta_queued': 'Queued behind active analysis · Model {model}',
  'local_telemetry.settings.meta_queued_unknown_model': 'Queued behind active analysis',
  'local_telemetry.settings.meta_completed': 'Completed in {seconds}s',
  'local_telemetry.settings.meta_completed_ready': 'Analysis report ready',
  'local_telemetry.settings.meta_saved': 'Snapshot only (no analysis report)',
} as const

export type FoundationCatalog = typeof enFoundationCatalog
