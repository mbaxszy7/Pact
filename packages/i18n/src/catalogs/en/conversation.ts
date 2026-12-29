export const enConversationCatalog = {
  // Roles & speakers
  'conversation.archive.project_unavailable':
    'Restore or re-add its Project first, then try Undo again.',
  'conversation.archive.worktree_unavailable':
    'The saved worktree needs verification. Open the session from Search and try restoring there.',
  'conversation.archive.undo_sidebar_unconfirmed':
    'Could not confirm that the Session is back in the sidebar. Try Undo again.',
  'conversation.archive.busy': 'The workspace is busy. Check its saved state before retrying.',
  'conversation.archive.worktree_owned': 'This worktree is in use by “{title}”.',
  'conversation.archive.branch_missing': 'The original branch “{branch}” no longer exists.',
  'conversation.archive.path_conflict':
    'The saved worktree path is occupied or could not be verified.',
  'conversation.archive.branch_changed':
    'The checkout is no longer attached to its original branch.',
  'conversation.archive.checkout_incomplete':
    'The interrupted worktree could not be verified. Inspect it and back up any changes before retrying.',
  'conversation.archive.checkout_missing': 'The original worktree needs to be recreated.',
  'conversation.archive.branch_occupied':
    'The original branch “{branch}” is checked out in another worktree.',
  'conversation.archive.settling':
    'The archive is still settling. Check its result before restoring.',
  'conversation.archive.title': 'This session is archived',
  'conversation.archive.description': 'Restore this session to continue working.',
  'conversation.archive.recreate_description': 'Restoring will recreate the original worktree.',
  'conversation.archive.restore': 'Restore session',
  'conversation.archive.recreate': 'Restore session and recreate worktree',
  'conversation.archive.restoring': 'Restoring…',
  'conversation.archive.restore_failed': 'Couldn’t restore the session.',
  'conversation.archive.restore_unconfirmed':
    'The result is unconfirmed. Check the saved session state before retrying.',
  'conversation.role.lead': 'Lead',
  'conversation.role.specialist': 'Specialist',
  'conversation.role.you': 'You',
  'conversation.role.agent_generic': 'Agent',
  'conversation.role.all_agents': 'All Agents',
  'conversation.role.main_chat': 'Main chat',
  'conversation.role.side_chat': 'Side chat',
  'conversation.role.send_to_main_desc': 'Send to the main chat',

  // Comment source labels
  'conversation.comment_source.unavailable': 'Source unavailable',
  'conversation.comment_source.plan_version': 'Plan v{version}',
  'conversation.comment_source.review': 'Review',
  'conversation.comment_source.message': 'Message',

  // Plan status labels
  'conversation.plan_status.needs_restore': 'Needs restore',
  'conversation.plan_status.drafting': 'Drafting',
  'conversation.plan_status.in_review': 'In review',
  'conversation.plan_status.paused_rounds': {
    one: 'Paused ({count} round)',
    other: 'Paused ({count} rounds)',
  },
  'conversation.plan_status.approved': 'Approved',
  'conversation.plan_status.changes_requested': 'Changes requested',
  'conversation.plan_status.unreviewed': 'Unreviewed',
  'conversation.plan_status.original_version': 'Original version',

  // Review fix validation & dispatch
  'conversation.review_fix.validation.clear_before_btw':
    'Clear the selected review findings before starting a /btw side chat.',
  'conversation.review_fix.validation.send_or_clear_btw':
    'Send or clear your /btw side chat draft before starting a Fix.',
  'conversation.review_fix.validation.clear_before_rich':
    'Clear the selected review findings before sending images, skills, or a Pact command.',
  'conversation.review_fix.validation.send_or_clear_rich':
    'Send or clear images, skills, or Pact commands in Composer before starting a Fix.',
  'conversation.review_fix.validation.save_open_comment':
    'Save or cancel your open comment before sending this fix.',
  'conversation.review_fix.validation.target_all': 'Review fixes target {target}. Remove @all.',
  'conversation.review_fix.validation.target_all_staged':
    'Review fixes target {target}. Remove @all or clear the selected review findings.',
  'conversation.review_fix.validation.target_other':
    'Review fixes target {target}. Remove @{agent}.',
  'conversation.review_fix.validation.target_other_staged':
    'Review fixes target {target}. Remove @{agent} or clear the selected review findings.',
  'conversation.review_fix.validation.note_too_long':
    'Fix note is too long (maximum 32,768 characters).',
  'conversation.review_fix.drafts_loading':
    'Comment drafts are still loading. Try again in a moment.',
  'conversation.review_fix.start_failed_internal':
    'This fix action could not start. Refresh and try again.',
  'conversation.review_fix.start_failed': 'Couldn’t start that fix action. Refresh and try again.',

  // Conversation view, transcript & empty states
  'conversation.stop.stopping': 'Stopping…',
  'conversation.stop.role': 'Stop {role} response',
  'conversation.stop.background': 'Stop background work',
  'conversation.steer.workflow_wait': 'New workflows wait until the current response finishes.',
  'conversation.steer.lead_only': 'Steer is only available while the Lead Agent is responding.',
  'conversation.steer.current_only': 'Steer is available only for the Agent currently responding.',
  'conversation.steer.resolve_first': 'Resolve the current interaction first.',
  'conversation.recovery.none_found': 'No recovery snapshot was found for this session.',
  'conversation.recovery.lookup_failed':
    'Couldn’t look up recovery snapshots right now. Try again.',
  'conversation.hint.role_reviews_code_ro': '{name} (@{slug}) reviews code (read-only).',
  'conversation.hint.fallback_reviews_code': '{label} reviews code.',
  'conversation.hint.plan_reviewer_ro':
    'Plan reviewer @{slug} must be read-only (use @advisor or a read-only role).',
  'conversation.hint.plan_draft_review': 'Lead drafts plan · {name} (@{slug}) reviews plan.',
  'conversation.plan_button': 'Plan',
  'conversation.side_chat.context_from_main': 'Context from main chat',
  'conversation.transcript.aria': 'Conversation messages',
  'conversation.transcript.loading': 'Loading messages…',
  'conversation.transcript.scroll_earlier': 'Scroll up for earlier messages.',
  'conversation.transcript.scroll_newer': 'Scroll down for newer messages.',
  'conversation.transcript.beginning': 'Beginning of conversation.',
  'conversation.transcript.loading_latest': 'Loading latest messages…',
  'conversation.transcript.jump_latest': 'Jump to latest',
  'conversation.transcript.scroll_bottom': 'Scroll to bottom',
  'conversation.transcript.retry_loading_aria': 'Retry loading messages',
  'conversation.empty.loading_side_chat': 'Loading side chat settings…',
  'conversation.empty.side_chat_generic': 'Ask in this side chat',
  'conversation.empty.ask_agent': 'Ask {agent}',
  'conversation.empty.start_lead': 'Start with Lead',
  'conversation.empty.side_chat_hint':
    'Ask about the main chat, or type @Main to send a takeaway back.',
  'conversation.empty.main_hint': 'Ask a question, describe a change, or type @ to mention a role.',
  'conversation.remote.version_mismatch_title': 'Pact on “{host}” is on a different version',
  'conversation.remote.version_mismatch_title_generic':
    'Pact on the remote host is on a different version',
  'conversation.remote.version_mismatch_desc':
    'Update Pact to the latest version on both devices, then retry loading this session.',
  'conversation.remote.invalid_response_title': 'Couldn’t read session data from “{host}”',
  'conversation.remote.invalid_response_title_generic':
    'Couldn’t read session data from the remote host',
  'conversation.remote.invalid_response_desc':
    'Retry loading this session, or check that both devices are running compatible Pact versions.',

  // Editorial messages, runs, work logs & hover actions
  'conversation.expert.working': 'Working…',
  'conversation.expert.failed': 'Delegation failed',
  'conversation.expert.stopped': 'Delegation stopped',
  'conversation.expert.completed': 'Completed',
  'conversation.expert.files_edited': {
    one: '{count} file edited',
    other: '{count} files edited',
  },
  'conversation.expert.read_only': 'Read-only',
  'conversation.expert.continued': 'Continued',
  'conversation.duration.seconds': '{seconds}s',
  'conversation.duration.minutes': '{minutes}m',
  'conversation.duration.minutes_seconds': '{minutes}m {seconds}s',
  'conversation.system.undo_restore': 'Undo restore',
  'conversation.system.restored_forked_title':
    'Workspace files were restored and a new session was forked. Agents in this session are notified on your next message.',
  'conversation.system.restored_title':
    'Workspace files were restored. Agents are notified on your next message.',
  'conversation.system.restored_files': {
    one: 'Restored {count} file',
    other: 'Restored {count} files',
  },
  'conversation.system.restored_files_forked': {
    one: 'Restored {count} file & forked',
    other: 'Restored {count} files & forked',
  },
  'conversation.system.native_rebuilt': '{agent} native session rebuilt',
  'conversation.message.reply_to_aria': 'Reply to {role}',
  'conversation.message.open_side_chat_title': 'Open side chat: {title}',
  'conversation.message.from_side_chat': 'From side chat',
  'conversation.message.background_update': 'Background update',
  'conversation.message.background_update_earlier': 'Background update · Earlier task',
  'conversation.message.background_unsaved': 'The background update could not be saved.',
  'conversation.run.status.cancelled': 'Cancelled',
  'conversation.run.status.stopped': 'Stopped',
  'conversation.run.status.failed': 'Failed',
  'conversation.run.status.reply_finished': 'Reply finished',
  'conversation.run.status.completed': 'Completed',
  'conversation.run.view_response': 'View response',
  'conversation.run.previous_attempts': {
    one: 'Previous {count} attempt',
    other: 'Previous {count} attempts',
  },
  'conversation.run.loading_earlier': 'Loading earlier attempts…',
  'conversation.run.load_earlier': 'Load earlier attempts',
  'conversation.context_mode.clean_on': 'No prior chat',
  'conversation.context_mode.clean_off': 'With prior chat',
  'conversation.context_mode.clean_on_note':
    'Sends only this message so prior detours cannot bias @{role}',
  'conversation.context_mode.clean_off_note':
    'Includes earlier messages and file changes from this session',
  'conversation.context_mode.toggle_aria': 'Toggle whether to include earlier chat history',
  'conversation.context_mode.fresh_view_badge': 'Fresh view · no prior chat',
  'conversation.context_mode.resumed_review': 'Continued review',
  'conversation.context_mode.view_previous_review': 'View previous review',
  'conversation.context_mode.new_chat': 'New chat',
  'conversation.context_mode.new_chat_desc': 'Start a fresh thread with current session context',
  'conversation.context_mode.thread_picker_aria': 'Choose review thread for @{role}',
  'conversation.context_mode.thread_clear_aria': 'Switch back to a new chat',
  'conversation.context_mode.just_now': 'Just now',
  'conversation.context_mode.resume_failed_title': 'Previous review thread is no longer available.',
  'conversation.context_mode.resend_fresh_thread': 'Resend in a fresh thread',
  'conversation.context_mode.followup_incompatible_command':
    'Send or clear your current /plan, /review, or /btw command before following up on a review thread.',
  'conversation.context_mode.resend_fresh_unavailable':
    'This failed review cannot be resent because its original input or active read-only role is no longer available.',
  'conversation.context_mode.parallel_hint': 'Parallel read-only check by {roles}',
  'conversation.context_mode.quote_chip_label': 'Quoted excerpt',
  'conversation.context_mode.quote_chip_remove_aria': 'Remove quoted excerpt',
  'conversation.selection.independent_check': 'Ask @{slug} independently without prior chat',
  'conversation.selection.independent_check_short': 'Ask @{slug}',
  'conversation.fanout.card_aria': 'Parallel specialist checks',
  'conversation.fanout.heading': 'Parallel checks',
  'conversation.fanout.running_title': 'Parallel checks · {summary}',
  'conversation.fanout.summary_other': '{count} incomplete',
  'conversation.fanout.summary_running': '{count} running',
  'conversation.fanout.summary_queued': '{count} queued',
  'conversation.fanout.summary_waiting': '{count} waiting',
  'conversation.fanout.summary_skipped': '{count} skipped',
  'conversation.fanout.summary_cancelled': '{count} cancelled',
  'conversation.fanout.summary_declined': '{count} declined',
  'conversation.fanout.status.waiting_lead': 'Waiting for Lead',
  'conversation.fanout.status.cancelled': 'Cancelled',
  'conversation.fanout.status.declined': 'Declined',
  'conversation.fanout.cancelled': 'Task cancelled',
  'conversation.fanout.declined': 'User declined the request',
  'conversation.fanout.role_stopped': 'Stopped when role settings were saved',
  'conversation.fanout.role_changed': 'Role settings changed',
  'conversation.fanout.role_retired': 'Role is no longer active',
  'conversation.fanout.turn_superseded': 'Original turn is no longer active',
  'conversation.fanout.authorization_revoked': 'Authorization revoked',
  'conversation.fanout.session_stopped': 'Session stopped by the user',
  'conversation.fanout.lead_cancelled': 'Cancelled by Lead',
  'conversation.fanout.lead_cancelled_with_reason': 'Cancelled by Lead · {reason}',
  'conversation.fanout.triage_redundant': 'Cancelled as redundant',
  'conversation.fanout.incremental.analyzing':
    'Reviewing {arrived}/{total} results as they arrive…',
  'conversation.fanout.incremental.waiting':
    'Reviewed {arrived}/{total} results — waiting for the rest',
  'conversation.fanout.incremental.waiting_summary': 'Reviewed {arrived}/{total} — {summary}',
  'conversation.fanout.incremental.escalated':
    'Early finding from {arrived}/{total} — alerting Lead',
  'conversation.fanout.incremental.escalated_summary':
    'Early finding ({arrived}/{total}) — {summary}',
  'conversation.fanout.status.waiting_to_edit': 'Waiting to edit',
  'conversation.fanout.waiting_to_edit_detail': 'Waiting for current file edits to finish…',
  'conversation.fanout.cancel_waiting_aria': 'Cancel waiting @{slug} edit',
  'conversation.fanout.cancel_waiting_title': 'Cancel waiting @{slug} edit',
  'conversation.delegation.waiting_to_edit.cancel': 'Cancel',
  'conversation.fanout.done_title': 'Parallel checks complete ({total} specialists)',
  'conversation.fanout.failed_title': 'Parallel checks failed ({total} specialists)',
  'conversation.fanout.stopped_title': 'Parallel checks stopped ({total} specialists)',
  'conversation.fanout.finished_title': 'Parallel checks finished ({summary})',
  'conversation.fanout.summary_done': '{count} done',
  'conversation.fanout.summary_failed': '{count} failed',
  'conversation.fanout.summary_partial': '{count} partial',
  'conversation.fanout.summary_blocked': '{count} blocked',
  'conversation.fanout.summary_stopped': '{count} stopped',
  'conversation.fanout.collapse': 'Collapse',
  'conversation.fanout.expand': 'Details',
  'conversation.fanout.status.running': 'Running',
  'conversation.fanout.status.queued': 'Queued',
  'conversation.fanout.status.skipped': 'Skipped',
  'conversation.fanout.status.done': 'Done',
  'conversation.fanout.status.partial': 'Partial',
  'conversation.fanout.status.blocked': 'Blocked',
  'conversation.fanout.status.needs_approval': 'Needs approval',
  'conversation.fanout.status.needs_decision': 'Needs decision',
  'conversation.fanout.status.stopped': 'Stopped',
  'conversation.fanout.status.failed': 'Failed',
  'conversation.fanout.dirty_notice': 'Workspace files changed during read-only run:',
  'conversation.fanout.dirty_more': '+{count} more',
  'conversation.fanout.stop_specialist_aria': 'Stop @{slug} only',
  'conversation.fanout.stop_specialist_title': 'Stop only @{slug} (other specialists keep running)',
  'conversation.fanout.skip_queued_aria': 'Skip queued @{slug}',
  'conversation.fanout.skip_queued_title':
    'Skip this queued check (other specialists keep running)',
  'conversation.fanout.silent_qa_title': 'Silent Lead Q&A ({count})',
  'conversation.fanout.silent_qa_lead': 'Lead replied silently',
  'conversation.fanout.silent_qa_pending': 'Waiting for Lead reply…',
  'conversation.fanout.default_running_summary': 'Checking independently…',
  'conversation.fanout.default_queued_summary': 'Queued to run when a slot opens',
  'conversation.fanout.default_skipped_summary': 'Skipped before running',
  'conversation.fanout.default_done_summary': 'Finished read-only check',
  'conversation.fanout.default_stopped_summary': 'Stopped individually',
  'conversation.fanout.default_failed_summary': 'Check did not complete',
  'conversation.specialist_pane.aria': 'Specialist details',
  'conversation.specialist_pane.close_aria': 'Close specialist details',
  'conversation.specialist_pane.brief_heading': 'Delegation brief',
  'conversation.specialist_pane.expand_brief': 'Expand full brief',
  'conversation.specialist_pane.collapse_brief': 'Collapse brief',
  'conversation.specialist_pane.brief_loading': 'Loading brief…',
  'conversation.specialist_pane.brief_unavailable': 'Full brief unavailable.',
  'conversation.specialist_pane.steps_heading': 'Activity',
  'conversation.specialist_pane.findings_heading': 'Findings',
  'conversation.specialist_pane.no_steps': 'Waiting for first tool call…',
  'conversation.specialist_pane.loading_steps': 'Loading execution trace…',
  'conversation.specialist_pane.loading_findings': 'Loading findings…',
  'conversation.specialist_pane.no_steps_completed': 'No tool calls recorded.',
  'conversation.specialist_pane.no_findings':
    'Output will appear here once the specialist responds.',
  'conversation.specialist_pane.stop_only': 'Stop only @{slug} (keep other specialists running)',
  'conversation.specialist_pane.follow_up': 'Follow up with @{slug}',
  'conversation.specialist_pane.follow_up_selected': 'Following up with @{slug}',
  'conversation.specialist_pane.clarification_lead_speaker': 'Lead',
  'conversation.specialist_pane.clarification_lead_silent_tag': 'replied silently',
  'conversation.specialist_pane.clarification_user_speaker': 'You',
  'conversation.specialist_pane.clarification_pending_user': 'Waiting for your decision…',
  'conversation.specialist_pane.clarification_recommended': 'Recommended',
  'conversation.delegation.resume_failed_title': 'Automatic Lead resumption failed',
  'conversation.delegation.resume_paused_title': 'Automatic Lead resumption paused',
  'conversation.delegation.resume_failed_default':
    'Lead could not resume automatically. Review the findings and retry below.',
  'conversation.delegation.resume_reason_loop_breaker':
    'Repeated delegation failures paused automatic Lead resumption. Review the findings before retrying.',
  'conversation.delegation.resume_reason_restart':
    'Application restarted before Lead could resume. Review the findings and continue when ready.',
  'conversation.delegation.resume_reason_upgrade':
    'Previous Lead resumption failed before this upgrade. Review the findings and retry when ready.',
  'conversation.delegation.resume_reason_workspace_record':
    'Delegated changes could not be recorded safely. Inspect the repository before continuing.',
  'conversation.delegation.resume_reason_dispatch_not_started':
    'Lead resumption failed before reaching the Agent. Retry when ready.',
  'conversation.delegation.resume_reason_native_recovery':
    'Resolve the pending native recovery before resuming Lead.',
  'conversation.delegation.resume_reason_background_work':
    'Active background work prevented automatic Lead resumption. Retry once it finishes.',
  'conversation.delegation.resume_reason_background_unconfirmed':
    'Previous background work could not be confirmed before resuming Lead. Review and retry when ready.',
  'conversation.delegation.retry_resume': 'Resume Lead',
  'conversation.delegation.retrying_resume': 'Resuming…',
  'conversation.delegation.resume_thread_unavailable':
    'Previous review thread unavailable — start a fresh review instead.',
  'conversation.dock.pending_aria': 'Pending approvals and decisions',
  'conversation.dock.pending_counter': '{current} / {total} pending',
  'conversation.dock.prev_aria': 'Previous pending request',
  'conversation.dock.next_aria': 'Next pending request',
  'conversation.clarification.loading': 'Loading the full question…',
  'conversation.clarification.load_error':
    'Could not load the full question. Check the connection and host version.',
  'conversation.clarification.aria': 'Specialist decision needed',
  'conversation.clarification.title': '@{slug} needs your decision',
  'conversation.clarification.prompt_label': 'needs your decision',
  'conversation.clarification.recommended': 'Recommended',
  'conversation.clarification.reply_placeholder': 'Or enter another decision…',
  'conversation.clarification.send': 'Send decision',
  'conversation.message.responding_aria': '{name} is responding',
  'conversation.work_log.working': 'Working',
  'conversation.work_log.thinking': 'Thinking…',
  'conversation.work_log.running_command': 'Running {command}',
  'conversation.work_log.latest_50': 'Showing the latest 50 steps.',
  'conversation.work_log.latest_50_of_total': 'Showing the latest 50 of {total} steps.',
  'conversation.work_log.loading': 'Loading work log…',
  'conversation.work_log.retry': 'Retry work log',
  'conversation.work_log.show': 'Show work log',
  'conversation.work_log.live_aria': 'Current activity',
  'conversation.work_log.thought_label': 'Thought',
  'conversation.work_log.duration_seconds': '{seconds}s',
  'conversation.work_log.duration_minutes': '{minutes}m',
  'conversation.work_log.duration_minutes_seconds': '{minutes}m {seconds}s',
  'conversation.work_log.worked_duration': 'Worked for {duration}',
  'conversation.work_log.worked_steps': {
    one: 'Worked for {duration} · {count} step',
    other: 'Worked for {duration} · {count} steps',
  },
  'conversation.work_log.continued_duration': 'Continued for {duration}',
  'conversation.work_log.continued_steps': {
    one: 'Continued for {duration} · {count} step',
    other: 'Continued for {duration} · {count} steps',
  },
  'conversation.work_log.stopped_duration': 'Stopped · {duration}',
  'conversation.work_log.stopped_steps': {
    one: 'Stopped · {duration} · {count} step',
    other: 'Stopped · {duration} · {count} steps',
  },
  'conversation.work_log.interrupted_duration': 'Interrupted · {duration}',
  'conversation.work_log.interrupted_steps': {
    one: 'Interrupted · {duration} · {count} step',
    other: 'Interrupted · {duration} · {count} steps',
  },
  'conversation.work_log.group.read': {
    one: 'Read {count} file',
    other: 'Read {count} files',
  },
  'conversation.work_log.group.search': {
    one: 'Ran {count} search',
    other: 'Ran {count} searches',
  },
  'conversation.work_log.group.command': {
    one: 'Ran {count} command',
    other: 'Ran {count} commands',
  },
  'conversation.work_log.group.edit': {
    one: 'Edited {count} file',
    other: 'Edited {count} files',
  },
  'conversation.steer_tail.stopped': 'Stopped before replying to this message.',
  'conversation.steer_tail.interrupted': 'Interrupted before replying to this message.',
  'conversation.run_outcome.stopped': 'Stopped',
  'conversation.run_outcome.context_limit': 'Context limit reached',
  'conversation.run_outcome.interrupted_before_completion': 'Interrupted before completion',
  'conversation.run_outcome.reply_interrupted': 'Reply interrupted',
  'conversation.run_outcome.no_visible_output': 'Turn finished with no visible output',
  'conversation.delegation.pre_start.aria': 'Specialist request for {role}',
  'conversation.delegation.pre_start.status.failed': 'Failed to start',
  'conversation.delegation.pre_start.status.declined': 'Declined',
  'conversation.delegation.pre_start.status.cancelled': 'Cancelled',
  'conversation.delegation.pre_start.goal_label': 'Goal',
  'conversation.delegation.pre_start.reason_label': 'Reason',
  'conversation.delegation.pre_start.no_reason_failed':
    'Could not start before the specialist began.',
  'conversation.delegation.pre_start.no_reason_declined': 'Request was declined before running.',
  'conversation.delegation.pre_start.no_reason_cancelled':
    'Cancelled before the specialist started.',
  'conversation.message.copy_long_unavailable': 'Copy unavailable for long messages',
  'conversation.message.copying': 'Copying message',
  'conversation.message.copied': 'Message copied',
  'conversation.message.copy_failed': 'Couldn’t copy message',
  'conversation.message.copy_yours': 'Copy your message',
  'conversation.message.copy_speaker': 'Copy {speaker} message',
  'conversation.message.copy_failed_sr': 'Copy failed',
  'conversation.message.fork_aria': 'Fork conversation from this reply',
  'conversation.message.fork_disabled_title': 'Wait for this session and native tasks to finish',
  'conversation.handoff.copying': 'Copying handoff',
  'conversation.handoff.copied': 'Handoff copied',
  'conversation.handoff.copy_failed': 'Couldn’t copy handoff',
  'conversation.handoff.copy': 'Copy handoff message',
  'conversation.handoff.from': '· from {label}',
  'conversation.speed.fast': 'Fast',

  // AgentActivityList & LargeBodyPreview
  'conversation.activity.aria': 'Agent activity',
  'conversation.activity.working_steps': {
    one: 'Working · {count} step',
    other: 'Working · {count} steps',
  },
  'conversation.activity.working_steps_shown': 'Working · {count} steps shown',
  'conversation.activity.log_steps': {
    one: 'Work log · {count} step',
    other: 'Work log · {count} steps',
  },
  'conversation.activity.log_steps_shown': 'Work log · {count} steps shown',
  'conversation.activity.preparing_summary': 'Preparing a summary…',
  'conversation.activity.collapse_aria': 'Collapse work log',
  'conversation.activity.collapse': 'Collapse',
  'conversation.activity.status.running': 'Running',
  'conversation.activity.status.failed': 'Failed',
  'conversation.activity.status.stopped': 'Stopped',
  'conversation.activity.status.completed': 'Completed',
  'conversation.large_body.long_message_note': 'Long message · Plain-text preview for performance',
  'conversation.large_body.message_preview_aria': 'Message preview',
  'conversation.large_body.work_log_kb': 'Work log detail · {kb} KB',
  'conversation.large_body.full_detail_aria': 'Full work log detail',
  'conversation.large_body.preview_detail_aria': 'Work log detail preview',
  'conversation.large_body.too_large':
    'Too large to expand here. The full details remain saved locally.',
  'conversation.large_body.load_more': 'Load more',

  // WorkspaceChangesCard & useConversationWorkspaceChanges
  'conversation.changes_card.aria': 'Changes from this response',
  'conversation.changes_card.edited_files': {
    one: 'Edited {count} file',
    other: 'Edited {count} files',
  },
  'conversation.changes_card.undo_in_progress': 'Undo in progress.',
  'conversation.changes_card.already_undone': 'Already undone.',
  'conversation.changes_card.waiting_finish': 'Waiting for file changes to finish.',
  'conversation.changes_card.versions_missing': 'Original or final file versions are missing.',
  'conversation.changes_card.recover_first': 'Recover files before Undo.',
  'conversation.changes_card.wait_current_op': 'Wait for the current operation to finish.',
  'conversation.changes_card.undo_concurrent_overlap':
    'Another session edited files during this turn. Undo is unavailable.',
  'conversation.changes_card.undo_workspace_busy': 'The workspace is busy. Try Undo again shortly.',
  'conversation.changes_card.undo_inherited_history': 'Inherited history is read-only.',
  'conversation.changes_card.undo_file_limit':
    'This turn changed too many files for automatic Undo.',
  'conversation.changes_card.undo_recording_interrupted':
    'This turn was interrupted before changes finished recording.',
  'conversation.changes_card.undo_snapshot_aged_out':
    'Saved snapshot history aged out for this turn.',
  'conversation.changes_card.undo_unavailable_desc': 'Undo is unavailable for these changes.',
  'conversation.changes_card.earlier_workspace_readonly':
    'Changes from an earlier workspace are read-only.',
  'conversation.changes_card.undo_unavailable_aria': 'Undo unavailable',
  'conversation.changes_card.undoing': 'Undoing',
  'conversation.changes_card.undo_partial': 'Undo ({undoable}/{total})',
  'conversation.changes_card.undo_partial_title':
    'Undo {undoable} of {total} undoable files in this card',
  'conversation.changes_card.undo_all_title': 'Undo all changes listed in this card',
  'conversation.changes_card.restore_title':
    'Restore workspace files back to the end of this reply',
  'conversation.changes_card.restore': 'Restore',
  'conversation.changes_card.view_changes': 'View changes',
  'conversation.changes_card.undo_file_aria': 'Undo {path}',
  'conversation.changes_card.loading_files': 'Loading files…',
  'conversation.changes_card.show_files': {
    one: 'Show {count} file',
    other: 'Show {count} files',
  },
  'conversation.changes_card.show_more_files': {
    one: 'Show {count} more file',
    other: 'Show {count} more files',
  },
  'conversation.changes_card.load_queue_full':
    'Too many changed file lists are loading right now. Try again.',
  'conversation.changes_card.load_timeout': 'Loading changed files took too long. Try again.',
  'conversation.changes_card.load_wrong_session':
    'These file changes do not belong to this session.',
  'conversation.changes_card.load_stale': 'Changed files were updated while loading. Try again.',
  'conversation.changes_card.load_too_many': 'Too many changed files to display at once.',
  'conversation.changes_card.load_duplicates': 'Changed file list contained duplicate paths.',
  'conversation.changes_card.load_incomplete': 'Changed file list is incomplete. Try again.',
  'conversation.changes_card.load_next_failed': 'Couldn’t load the next page of changed files.',
  'conversation.changes_card.load_empty': 'No changed files were recorded for this turn.',
  'conversation.changes_card.load_failed': 'Couldn’t load changed files.',

  // MessageSelectionSurface & MessageMarkdown
  'conversation.selection.max_chars': 'Select at most 20,000 characters for one Comment.',
  'conversation.selection.unquotable':
    'This selection includes text that cannot be quoted. Select original text only.',
  'conversation.selection.verify_incomplete': 'The complete selection could not be verified.',
  'conversation.selection.verify_failed': 'The selection could not be verified.',
  'conversation.selection.doc_load_failed':
    'Document loading failed. Retry loading, then select the text again.',
  'conversation.selection.position_unavailable': 'The original selection position is unavailable.',
  'conversation.selection.viewport_unavailable': 'The document viewport is unavailable.',
  'conversation.selection.outside_viewport':
    'The original selection position is outside the viewport.',
  'conversation.selection.locate_failed': 'Couldn’t locate that selection here.',
  'conversation.selection.extend_failed': 'Couldn’t extend that selection here.',
  'conversation.selection.plan_text_aria': 'Plan text',
  'conversation.selection.comment_aria': 'Comment on selected text',
  'conversation.selection.comment_short': 'Comment',
  'conversation.selection.checking': 'Checking selection…',
  'conversation.selection.ask_side_chat': 'Ask in side chat',
  'conversation.selection.side_chat_short': 'Side chat',

  // Comment editor & draft chips & sent comments
  'conversation.comment_editor.edit_title': 'Edit comment',
  'conversation.comment_editor.new_title': 'New comment',
  'conversation.comment_editor.close_aria': 'Close Comment editor',
  'conversation.comment_editor.comment_aria': 'Comment',
  'conversation.comment_editor.adding': 'Adding…',
  'conversation.comment_editor.add_shortcut': 'Enter to add · Shift+Enter for a new line',
  'conversation.comment_editor.drafts_aria': 'Attached Comment drafts',
  'conversation.comment_editor.quoted_selection': 'Quoted selection',
  'conversation.comment_editor.return_source_aria': 'Return to Comment source',
  'conversation.comment_editor.return_source_title': 'Return to source',
  'conversation.comment_editor.remove_draft_aria': 'Remove Comment draft',
  'conversation.comment_editor.draft_pages_aria': 'Comment draft pages',
  'conversation.comment_editor.first_drafts': 'First drafts',
  'conversation.comment_editor.more_drafts': 'More drafts',
  'conversation.sent_comments.label': {
    one: 'Comment',
    other: 'Comments',
  },
  'conversation.sent_comments.unavailable': 'Comments unavailable.',
  'conversation.sent_comments.loading_aria': 'Loading comments',
  'conversation.sent_comments.first': 'First Comments',
  'conversation.sent_comments.view': 'View Comments',
  'conversation.sent_comments.more': 'More Comments',

  // ComposerIsland & ComposerEditor & useSkillComposer
  'conversation.composer.edit_failed': 'Couldn’t apply that edit. Your draft was kept.',
  'conversation.composer.skill_failed': 'Couldn’t apply that skill. Your draft was kept.',
  'conversation.composer.mention_failed': 'Couldn’t insert that mention. Your draft was kept.',
  'conversation.composer.commands_main_only':
    'Pact commands (/plan, /review, /btw) can only be used in the main chat.',
  'conversation.composer.btw_reply_first':
    'Reply to the active questions before starting a /btw side chat.',
  'conversation.composer.btw_clear_saved':
    'Send or clear the saved message before starting a /btw side chat.',
  'conversation.composer.btw_remove_attachments':
    'Remove attached images or draft comments before starting a /btw side chat.',
  'conversation.composer.write_before_main': 'Write a message before sending to the main chat.',
  'conversation.composer.queue_full':
    'One message is already queued. Edit or remove it before queuing another.',
  'conversation.composer.send_answers_before_command':
    'Send your answers as a reply before starting another Pact command.',
  'conversation.composer.worktree_recovery_aria': 'Worktree recovery',
  'conversation.composer.worktree_missing_title': 'Worktree directory is missing on disk',
  'conversation.composer.worktree_missing_body':
    '{path} was removed outside Pact. Recreate the worktree from branch {branch} or archive this session to keep its chat history.',
  'conversation.composer.archive_session': 'Archive session',
  'conversation.composer.recreating': 'Recreating…',
  'conversation.composer.recreate_worktree': 'Recreate worktree',
  'conversation.composer.workspace_recovery_aria': 'Workspace recovery',
  'conversation.composer.workspace_recovery_title': 'Workspace changes need recovery',
  'conversation.composer.workspace_recovery_desc':
    'An earlier undo was interrupted mid-write. Restore the latest safety snapshot to unlock edits.',
  'conversation.composer.restore_snapshot': 'Restore snapshot',
  'conversation.composer.plan_recovery_required': 'Plan recovery required',
  'conversation.composer.plan_recovery_desc':
    'Restore the saved plan to continue. Your previous answers and message draft are kept.',
  'conversation.composer.reply_unconfirmed_can_answer':
    'Your previous reply was not confirmed. You can send a follow-up answer.',
  'conversation.composer.reply_needs_recovery':
    'Your previous reply needs recovery before another answer can be sent.',
  'conversation.composer.answer_progress_aria': 'Answer progress',
  'conversation.composer.answers_queued': 'Answers queued',
  'conversation.composer.processing_answers': 'Processing your answers',
  'conversation.composer.answers_sent': 'Answers sent',
  'conversation.composer.draft_kept_until_resolved':
    'Your message draft is kept until these questions are resolved.',
  'conversation.composer.stop': 'Stop',
  'conversation.composer.restore_returned_title':
    'Replace the current draft with the returned message',
  'conversation.composer.restoring': 'Restoring…',
  'conversation.composer.restore_returned': 'Restore returned message',
  'conversation.composer.sent_to_main': 'Sent to main chat',
  'conversation.composer.sent_to_main_queued': 'Sent to main chat (queued)',
  'conversation.composer.view': 'View',
  'conversation.composer.dismiss_main_sync_aria': 'Dismiss main chat notification',
  'conversation.composer.selected_findings_aria': 'Selected review findings to repair',
  'conversation.composer.clear_selected_findings_aria': 'Clear selected review findings',
  'conversation.composer.restoring_unsent': 'Restoring unsent message…',
  'conversation.composer.unsent_restored': 'Unsent message restored',
  'conversation.composer.unsent_available': 'Previous unsent message is available',
  'conversation.composer.restore_to_input': 'Restore to input',
  'conversation.composer.sending_replaces_returned':
    'Sending your current draft replaces the returned message.',
  'conversation.composer.placeholder_repair': 'Optional note for {role}, or press Send…',
  'conversation.composer.placeholder_default': 'What should we tackle next?',
  'conversation.composer.placeholder_workers_active':
    'Roles are checking in the background — message Lead anytime…',
  'conversation.composer.placeholder_writer_active':
    'Files are being updated — chat or run commands anytime…',
  'conversation.composer.write_lease_current_role':
    '@{role} is editing files · Chat and commands work; file edits resume when done',
  'conversation.composer.write_lease_current_background':
    'Background work is editing files · Chat and commands work; file edits resume when done',
  'conversation.composer.placeholder_main_only': 'Mention @Main to send to main chat',
  'conversation.composer.placeholder_paused': 'Agent actions are paused',
  'conversation.composer.message_aria': 'Message',
  'conversation.composer.native_skills_aria': 'Native Skills',
  'conversation.composer.skill_source_native': 'Native',
  'conversation.composer.no_matching_skills': 'No matching Skills.',
  'conversation.composer.prev_agent_skills_aria': 'Previous {agent} Skills',
  'conversation.composer.prev_skills': 'Previous Skills',
  'conversation.composer.more_agent_skills_aria': 'More {agent} Skills',
  'conversation.composer.more_skills': 'More Skills',
  'conversation.composer.loading_skills': 'Loading native Skills…',
  'conversation.composer.recipients_aria': 'Message recipients',
  'conversation.composer.capability_edit': 'Edit',
  'conversation.composer.add_images_aria': 'Add images',
  'conversation.composer.add_images_title': 'Add images · paste or drop also works',
  'conversation.composer.send_to_main': 'Send to main',
  'conversation.composer.send_repair_with': '{action} with {role}',
  'conversation.composer.send_message': 'Send message',
  'conversation.composer.sending': 'Sending…',
  'conversation.composer.agent_settings_aria': '{agent} settings',
  'conversation.composer.comments_load_failed': 'Couldn’t load comments.',
  'conversation.composer.open_skill_aria': 'Open {agent} Skill {name}',
  'conversation.composer.open_skill_title': '{agent} · {name} · Open Skill document',
  'conversation.composer.list_capacity_exceeded':
    'List formatting capacity exceeded. The complete draft is shown as plain text.',
  'conversation.composer.undo_too_large':
    'This edit is too large to undo safely. Your draft was kept.',
  'conversation.composer.exceeds_capacity':
    'This edit exceeds the Composer capacity. Your draft was kept.',
  'conversation.composer.label_mismatch':
    'An input label no longer matched its text. Your draft was kept.',
  'conversation.composer.draft_kept': 'Your draft was kept.',
  'conversation.composer.list_edit_failed':
    'This list edit could not be applied. Your draft was kept.',
  'conversation.composer.list_edit_failed_short': 'This list edit could not be applied.',
  'conversation.composer.memory_limit':
    'Open drafts and pending messages need too much memory. Your previous draft was kept.',
  'conversation.composer.apply_edit_failed':
    'Pact could not apply this edit. Your previous draft was kept.',
  'conversation.composer.composition_failed':
    'This composition could not be applied. Your draft was kept.',
  'conversation.composer.clipboard_capacity':
    'The selected Skill labels exceed clipboard capacity. Your draft was kept.',
  'conversation.composer.clipboard_capacity_short':
    'The selected Skill labels exceed clipboard capacity.',
  'conversation.composer.clipboard_mismatch':
    'Clipboard Skill labels do not match the copied text.',
  'conversation.composer.clipboard_unreadable': 'Clipboard Skill labels could not be read.',
  'conversation.composer.drag_drop_unavailable':
    'Drag and drop is unavailable here. Copy and paste preserves Skill labels.',
  'conversation.skill.pact_plan_desc': 'Clarify, plan and collaborate',
  'conversation.skill.pact_review_desc': 'Review code and handle feedback',
  'conversation.skill.pact_btw_desc': 'Ask a side question in a new side chat',
  'conversation.skill.range_of': '{start}–{end} of {total}',
  'conversation.skill.target_main': 'the main chat target ({agent})',
  'conversation.skill.target_lead': 'your Lead Agent ({agent})',
  'conversation.skill.target_selected': 'your selected Agent @{target} ({agent})',
  'conversation.skill.not_configured_session': '{agent} is not configured in this session.',
  'conversation.skill.not_configured_side_chat': '{agent} is not configured in this side chat.',
  'conversation.skill.wrong_agent': '/{name} belongs to {owner}. It does not match {target}.',
  'conversation.skill.load_failed': 'Skills could not be loaded.',
  'conversation.skill.check_timeout': 'Couldn’t finish checking skills in time. Try again.',
  'conversation.skill.unavailable_for': '/{name} is unavailable for {target}.',
  'conversation.skill.changed_in': '/{name} changed in {target}. Select it again.',
  'conversation.skill.verify_failed':
    'The selected Skills could not be verified. Open / to try again.',
  'conversation.skill.load_more_failed': 'More Skills could not be loaded. Try again.',
  'conversation.skill.discovery_unavailable':
    'Native Skill discovery is unavailable. Open / again to refresh its catalog.',
  'conversation.skill.retired_all':
    '@all has been retired. Send directly to the Lead Agent or mention a configured @role.',
  'conversation.skill.retired_agent':
    '@claude, @codex, and @agy have been retired. Mention a configured @role (for example @advisor) or send directly to the Lead Agent.',
  'conversation.skill.retired_build':
    '/build has been retired. Send your request directly to the Lead Agent, or use /plan or /review.',
  'conversation.skill.too_many': 'Too many skills selected at once (over capacity).',
  'conversation.skill.changed_select_again': 'The selected skill command changed. Select it again.',
  'conversation.skill.choose_one_role': 'Choose one target role for this message.',
  'conversation.skill.choose_one_pact': 'Choose one Pact Skill for this task.',
  'conversation.skill.universal_group_heading': 'Universal skills · All CLIs',
  'conversation.skill.native_group_suffix': '{agent} · Native',
  'conversation.skill.scope_project': 'Project',
  'conversation.skill.scope_global': 'Global',
  'conversation.skill.universal_unavailable':
    '/{name} changed or is unavailable. Review it and select it again.',
  'conversation.composer.open_universal_skill_aria': 'Open universal skill {name}',
  'conversation.composer.open_universal_skill_title': 'Open {name} (Universal skill)',
  'conversation.skill_panel.universal_global': 'Pact global',
  'conversation.skill_panel.universal_project': 'Project (.agents/skills)',
  'conversation.skill_panel.scripts_notice':
    'This skill includes executable scripts. Whether scripts can run depends on the active Agent CLI’s permissions and sandbox.',
  'conversation.skill_panel.aria': 'Skill document',
  'conversation.skill_panel.viewer_unavailable':
    'Document viewer is unavailable. Showing Markdown source.',
  'conversation.skill_panel.restore_aria': 'Restore Skill preview',
  'conversation.skill_panel.expand_aria': 'Expand Skill preview',
  'conversation.skill_panel.close_aria': 'Close Skill preview',
  'conversation.skill_panel.loading': 'Loading Skill document…',
  'conversation.skill_panel.no_markdown':
    'The agent didn’t provide Markdown documentation for this skill.',
  'conversation.skill_panel.arguments': 'Arguments: {hint}',
  'conversation.skill_panel.opening': 'Opening document…',

  // ConversationImages & ImageGallery
  'conversation.images.preview_failed': 'Preview could not load.',
  'conversation.images.preparing_aria': 'Preparing {name}',
  'conversation.images.preview_aria': 'Preview {name}',
  'conversation.images.preparing': 'Preparing…',
  'conversation.images.could_not_add': 'Couldn’t add',
  'conversation.images.remove_aria': 'Remove {name}',
  'conversation.images.attached_aria': 'Attached images',
  'conversation.images.message_aria': 'Message images',
  'conversation.images.count': {
    one: '{count} image',
    other: '{count} images',
  },
  'conversation.images.prev_aria': 'Previous images',
  'conversation.images.next_aria': 'Next images',
  'conversation.images.load_failed': 'Couldn’t load image.',
  'conversation.images.loading_original': 'Loading original…',
  'conversation.images.gallery_aria': 'Image preview',
  'conversation.images.close_aria': 'Close image preview',
  'conversation.images.close_title': 'Close (Esc)',
  'conversation.images.prev_image_aria': 'Previous image',
  'conversation.images.next_image_aria': 'Next image',
  'conversation.images.filmstrip_aria': 'Image filmstrip',

  // QueueMessageBar
  'conversation.queue.disabled': 'Queue disabled',
  'conversation.queue.enable': 'Enable queue',
  'conversation.queue.disable': 'Disable queue',
  'conversation.queue.agent_mismatch':
    '{responding} is replying right now, so this message for {target} can’t be steered.',
  'conversation.queue.state.sending': 'Sending message…',
  'conversation.queue.state.unconfirmed': 'Delivery unconfirmed',
  'conversation.queue.state.paused': 'Queue paused',
  'conversation.queue.state.waiting_incomplete':
    'Waiting for background work · Response incomplete',
  'conversation.queue.state.waiting': 'Waiting for background work',
  'conversation.queue.state.queued': 'Queued',
  'conversation.queue.attachments.images': {
    one: '{count} image',
    other: '{count} images',
  },
  'conversation.queue.attachments.comments': {
    one: '{count} Comment',
    other: '{count} Comments',
  },
  'conversation.queue.attachments.skills': {
    one: '{count} Skill',
    other: '{count} Skills',
  },
  'conversation.queue.attachments.terminals': {
    one: '{count} terminal',
    other: '{count} terminals',
  },
  'conversation.queue.attachments.conversations': {
    one: '{count} conversation',
    other: '{count} conversations',
  },
  'conversation.queue.steer_title': 'Send to the current response',
  'conversation.queue.steer': 'Steer',
  'conversation.queue.steer_info_aria': 'Why Steer is unavailable',
  'conversation.queue.remove_aria': 'Remove queued message',
  'conversation.queue.cancel_remove_title': 'Cancel and remove message',
  'conversation.queue.actions_aria': 'Queued message actions',
  'conversation.queue.more_actions': 'More actions',
  'conversation.queue.waiting_actor': "Waiting for {actor}'s current response.",
  'conversation.queue.then_replace': 'Then start this task instead of continuing /{kind}.',
  'conversation.queue.rebuilt_unconfirmed':
    ' · The original execution ended with unconfirmed delivery. You can remove this item from the queue.',
  'conversation.queue.paused_cross_session_permission':
    'Received from a lower-permission session. Resume when ready.',
  'conversation.queue.resume': 'Resume queue',
  'conversation.queue.check_status': 'Check status',
  'conversation.queue.edit_message': 'Edit message',

  // PermissionMenu
  'conversation.permission.native.label': 'Native settings',
  'conversation.permission.native.desc': 'Use your native permission configuration.',
  'conversation.permission.ask.label': 'Ask for approval',
  'conversation.permission.ask.desc': 'Ask when an action needs your permission.',
  'conversation.permission.auto.label': 'Auto',
  'conversation.permission.auto.desc': 'Let the native reviewer assess approval requests.',
  'conversation.permission.full.label': 'Full access',
  'conversation.permission.full.desc':
    'No tool-approval prompts. Task and native policy limits still apply.',
  'conversation.permission.readonly_title':
    'Lead is in Read-only coordinator mode. Code changes are delegated to writable roles. Click to open Session settings.',
  'conversation.permission.readonly_aria': 'Lead access: Read-only. Open Session settings',
  'conversation.permission.current_task': 'Current task: {mode}.',
  'conversation.permission.current_task_ro':
    'Current task: {mode}. Project changes are blocked during this planning or review task.',
  'conversation.permission.save_failed':
    'Permission change was not confirmed. Check the refreshed selection before trying again.',
  'conversation.permission.trigger_title': 'Permissions for the next task: {mode}.',
  'conversation.permission.trigger_title_with_scope':
    'Permissions for the next task: {mode}. {scope}',
  'conversation.permission.trigger_aria': '{role} permissions for the next task: {mode}',
  'conversation.permission.pending_next': 'Pending · next task',
  'conversation.permission.menu_aria': '{role} permissions',
  'conversation.permission.confirm_full_title': 'Enable Full access for {role}?',
  'conversation.permission.confirm_full_desc':
    'Allow file edits and network access beyond this project without asking first. Built-in safety limits and plan or question prompts still apply.',
  'conversation.permission.confirm_full_scope': 'Applies only to {role} in this session.',
  'conversation.permission.enable_full_aria': 'Enable Full access',
  'conversation.permission.enable': 'Enable',
  'conversation.permission.applies_next': 'Applies to the next task. {scope}',
  'conversation.permission.current_unchanged': 'Current work is unchanged.',

  // SpeedMenu
  'conversation.speed_menu.native.label': 'Native',
  'conversation.speed_menu.native.desc': 'Follow the CLI speed setting.',
  'conversation.speed_menu.standard.label': 'Standard',
  'conversation.speed_menu.standard.desc': 'Request standard speed.',
  'conversation.speed_menu.fast.label': 'Fast',
  'conversation.speed_menu.fast.desc': 'Request native acceleration. May increase usage or cost.',
  'conversation.speed_menu.save_failed':
    'Speed change was not confirmed. Check the refreshed selection before trying again.',
  'conversation.speed_menu.trigger_aria': '{role} speed: {speed}',
  'conversation.speed_menu.trigger_title': '{role} speed for the next run: {speed}',
  'conversation.speed_menu.trigger_label': 'Speed: {speed}',
  'conversation.speed_menu.menu_aria': '{role} speed',
  'conversation.speed_menu.heading': '{role} · Speed',
  'conversation.speed_menu.native_only': 'This CLI uses its native speed.',
  'conversation.speed_menu.next_run': 'Next run · This session',
  'conversation.speed_menu.current_keeps': 'Current work keeps its original speed.',

  // ProjectContextMenu
  'conversation.project_menu.read_failed': 'Couldn’t read project details. Try again.',
  'conversation.project_menu.copy_failed': 'Couldn’t copy to the clipboard. Try again.',
  'conversation.project_menu.open_failed':
    'Couldn’t open the project folder. Try copying its path instead.',
  'conversation.project_menu.detached': 'Detached · {commit}',
  'conversation.project_menu.branch_unavailable': 'Branch unavailable',
  'conversation.project_menu.creating_worktree': 'Creating worktree…',
  'conversation.project_menu.switching_workspace': 'Switching workspace…',
  'conversation.project_menu.worktree_path_copied': 'Worktree path copied',
  'conversation.project_menu.project_path_copied': 'Project path copied',
  'conversation.project_menu.branch_copied': 'Branch name copied',
  'conversation.project_menu.worktree_title': 'Isolated worktree: {branch} · {path}',
  'conversation.project_menu.worktree_aria': 'Isolated worktree: {branch}',
  'conversation.project_menu.folder_title': 'Project folder',
  'conversation.project_menu.folder_aria': 'Project folder: {name}',
  'conversation.project_menu.loading': 'Loading',
  'conversation.project_menu.project_unavailable': 'Project unavailable',
  'conversation.project_menu.project_fallback': 'Project',
  'conversation.project_menu.git_branch_aria': 'Git branch: {branch}',
  'conversation.project_menu.worktree_actions_aria': 'Worktree actions',
  'conversation.project_menu.folder_actions_aria': 'Project folder actions',
  'conversation.project_menu.locked': 'Locked',
  'conversation.project_menu.branch_prefix': 'Branch: {branch}',
  'conversation.project_menu.base_prefix': 'Base: {base}',
  'conversation.project_menu.session_workspace': 'Session workspace',
  'conversation.project_menu.editable_until_first': 'Editable until 1st message',
  'conversation.project_menu.context_carries_over': 'Context carries over',
  'conversation.project_menu.blocked_active_work':
    'Finish active work before switching to an isolated worktree.',
  'conversation.project_menu.blocked_active_work_exit':
    'Finish active work before switching back to Main.',
  'conversation.project_menu.blocked_collaboration_task':
    'Finish or cancel the active Plan/Review task before switching to an isolated worktree.',
  'conversation.project_menu.blocked_collaboration_task_exit':
    'Finish or cancel the active Plan/Review task before switching back to Main.',
  'conversation.project_menu.new_worktree': 'New isolated worktree',
  'conversation.project_menu.base_branch_aria': 'Worktree base branch',
  'conversation.project_menu.base_head': 'Base: HEAD',
  'conversation.project_menu.new_branch_aria': 'New worktree branch name',
  'conversation.project_menu.branch_auto_placeholder': 'Branch (auto)',
  'conversation.project_menu.create_switch': 'Create & switch worktree',
  'conversation.project_menu.existing_worktrees': 'Existing worktrees',
  'conversation.project_menu.preserved_reuse': 'Preserved · reuse',
  'conversation.project_menu.use': 'Use',
  'conversation.project_menu.jump': 'Jump',
  'conversation.project_menu.open_worktree_finder': 'Open worktree in Finder',
  'conversation.project_menu.open_worktree_explorer': 'Show worktree in Explorer',
  'conversation.project_menu.open_worktree_folder': 'Open worktree folder',
  'conversation.project_menu.open_finder': 'Open in Finder',
  'conversation.project_menu.open_explorer': 'Show in Explorer',
  'conversation.project_menu.open_folder': 'Open folder',
  'conversation.project_menu.copy_worktree_path': 'Copy worktree path',
  'conversation.project_menu.copy_path': 'Copy path',
  'conversation.project_menu.copy_branch': 'Copy branch name',
  'conversation.project_menu.branch_actions_aria': 'Git branch actions',
  'conversation.project_menu.detached_head': 'Detached HEAD',
  'conversation.project_menu.current_branch': 'Current branch',
  'conversation.project_menu.no_branch': 'No branch is checked out.',
  'conversation.project_menu.refreshing': 'Refreshing…',
  'conversation.project_menu.worktrees_loading': 'Loading worktree options…',
  'conversation.project_menu.worktrees_load_failed': 'Couldn’t load worktree options. Try again.',
  'conversation.project_menu.switch_back_to_main': 'Switch back to Main',
  'conversation.project_menu.switch_back_carries_over': 'Context carries over',
  'conversation.project_menu.switch_back_arrow': 'Switch',

  // WorktreePromoteDirtyModal
  'conversation.promote_dirty.title': 'Main directory has uncommitted changes',
  'conversation.promote_dirty.subtitle': 'Detected {summary} in the current project directory.',
  'conversation.promote_dirty.count_staged': '{count} staged',
  'conversation.promote_dirty.count_unstaged': '{count} modified',
  'conversation.promote_dirty.count_untracked': '{count} untracked',
  'conversation.promote_dirty.count_total': {
    one: '{count} changed file',
    other: '{count} changed files',
  },
  'conversation.promote_dirty.recommended': 'Recommended',
  'conversation.promote_dirty.option_copy_title': 'Bring current changes over',
  'conversation.promote_dirty.option_copy_desc':
    'Copies your current staged, unstaged, and untracked changes into the new worktree while keeping the main directory untouched.',
  'conversation.promote_dirty.option_clean_title': 'Start clean from HEAD',
  'conversation.promote_dirty.option_clean_desc':
    'Leaves current changes in the main directory untouched and starts the worktree clean.',
  'conversation.promote_dirty.blocked_different_base':
    'Unavailable because the target base branch differs from the main directory HEAD.',
  'conversation.promote_dirty.blocked_unmerged':
    'Unavailable while the main directory has unresolved merge conflicts.',
  'conversation.promote_dirty.blocked_submodule':
    'Unavailable while a Git submodule in the main directory has uncommitted changes.',
  'conversation.promote_dirty.blocked_reuse_dirty':
    'Unavailable because the preserved worktree already has uncommitted changes.',
  'conversation.promote_dirty.blocked_unborn':
    'Unavailable before the repository has an initial commit.',
  'conversation.promote_dirty.confirm': 'Switch to worktree',
  'conversation.promote_dirty.inspect_failed':
    'Couldn’t check uncommitted changes in the main directory. Try again.',

  // WorktreeExitConfirmModal
  'conversation.exit_worktree.title': 'Worktree has unmerged changes',
  'conversation.exit_worktree.title_unavailable': 'Confirm switching back to Main',
  'conversation.exit_worktree.subtitle': '{summary}',
  'conversation.exit_worktree.subtitle_unavailable':
    'Couldn’t verify whether this worktree has unsaved changes.',
  'conversation.exit_worktree.count_dirty': {
    one: '{count} uncommitted file',
    other: '{count} uncommitted files',
  },
  'conversation.exit_worktree.count_ahead': {
    one: '{count} commit ahead',
    other: '{count} commits ahead',
  },
  'conversation.exit_worktree.merged_note': 'Already merged into base branch',
  'conversation.exit_worktree.ignored_files_note':
    'Contains local ignored files (e.g. build output or modified .env)',
  'conversation.exit_worktree.option_keep_title': 'Keep worktree & switch to Main',
  'conversation.exit_worktree.option_keep_desc':
    'Preserves this worktree so you can return to or reuse it anytime under Existing worktrees.',
  'conversation.exit_worktree.option_remove_title':
    'Discard uncommitted changes & remove worktree folder',
  'conversation.exit_worktree.option_remove_desc':
    'Removes this checkout directory and uncommitted edits (committed Git branch history stays in Git).',
  'conversation.exit_worktree.remove_blocked_unavailable':
    'Unavailable while worktree status cannot be verified safely. Keep the worktree to avoid losing work.',
  'conversation.exit_worktree.confirm_keep': 'Switch to Main',
  'conversation.exit_worktree.confirm_remove': 'Remove & switch to Main',
  'conversation.exit_worktree.inspect_failed':
    'Couldn’t inspect this worktree before switching back. Try again.',

  // CollaborationActionBar & CollaborationReview
  'conversation.collab.action_internal_error':
    'This action could not start. Refresh and try again.',
  'conversation.collab.action_failed': 'Couldn’t complete that action. Refresh and try again.',
  'conversation.collab.restore_plan_response': 'Restore plan response',
  'conversation.collab.restore_saved_plan': 'Restore saved plan',
  'conversation.collab.recovery_response_desc':
    'Restore the saved response to continue. Your previous answers and message draft are kept.',
  'conversation.collab.restore_failed': 'Couldn’t restore that version. Your saved plan is intact.',
  'conversation.collab.delivery_attention': 'Your message delivery needs attention.',
  'conversation.collab.action.execute': 'Implement plan',
  'conversation.collab.action.review_plan': 'Review plan · {reviewer}',
  'conversation.collab.action.review_code': 'Review code · {reviewer}',
  'conversation.collab.action.update_plan': 'Update plan',
  'conversation.collab.action.fix_issues': 'Fix issues',
  'conversation.collab.action.continue_review': 'Continue review',
  'conversation.collab.action.rebind_advisor': 'Continue with Chief Advisor',
  'conversation.collab.detail.restore_response': ' — restore the saved response to continue.',
  'conversation.collab.detail.restore_plan': ' — restore the saved plan to continue.',
  'conversation.collab.limit_over': '{used} used; Session limit {max}',
  'conversation.collab.limit_headline': 'Plan review limit reached ({range})',
  'conversation.collab.limit_detail': ' — guide Lead in chat or continue review.',
  'conversation.collab.reviewer_changed': 'Plan reviewer changed',
  'conversation.collab.reviewer_changed_detail': ' — continue review with {reviewer}.',
  'conversation.collab.workflow_stopped': 'Workflow stopped',
  'conversation.collab.step_failed': 'Previous step failed',
  'conversation.collab.retry_or_guide': ' — retry this step or guide Lead in chat.',
  'conversation.collab.plan_approved': '{plan} approved',
  'conversation.collab.plan_ready': '{plan} ready',
  'conversation.collab.detail.need_writer':
    ' — implementation requires a writable role or Lead edit access.',
  'conversation.collab.detail.ready_to_implement': ' — ready to implement when you are.',
  'conversation.collab.detail.implement_when_ready': ' — implement when you are ready.',
  'conversation.collab.detail.ready_for_review': ' — ready for review with {reviewer}.',
  'conversation.collab.impl_ready_review': 'Implementation ready for review',
  'conversation.collab.detail.inspect_changes': ' — inspect changes with {reviewer}.',
  'conversation.collab.plan_changes_requested': 'Plan changes requested',
  'conversation.collab.review_findings_ready': 'Review findings ready',
  'conversation.collab.detail.update_plan_or_ask': ' — update the plan or ask a question below.',
  'conversation.collab.detail.fix_or_ask': ' — fix issues or ask a question below.',
  'conversation.collab.workflow_paused': 'Workflow paused',
  'conversation.collab.detail.continue_when_ready': ' — continue when you are ready.',
  'conversation.collab.needs_attention': 'Workflow action needs attention',
  'conversation.collab.next_step_aria': 'Workflow next step',
  'conversation.collab.proposal_aria': 'Pact Proposal',
  'conversation.collab.title_zero_writer':
    '{action}. Lead is Read-only and no writable role is configured.',
  'conversation.collab.title_draft_blocked': '{action}. Send or clear your draft first.',
  'conversation.collab.zero_writer_notice':
    'Lead is set to Read-only and no role can edit files. Switch Lead to Can edit files or add a writable role in {settings}.',
  'conversation.collab.session_settings_link': 'Session settings',
  'conversation.collab.hint.fix_draft_select':
    'Send below to ask a question, select findings above for a targeted fix, or click Fix to include your draft.',
  'conversation.collab.hint.fix_draft':
    'Send below to ask a question, or click Fix to include your draft.',
  'conversation.collab.hint.select_findings':
    'Send below to ask a question (findings stay docked after reply), or select findings above to bundle a Fix.',
  'conversation.collab.hint.clear_draft': 'Send or clear your draft before continuing this task.',
  'conversation.collab.verdict.accepted': 'Accepted',
  'conversation.collab.verdict.changes_requested': 'Changes requested',
  'conversation.collab.verdict.needs_user': 'Waiting for your input',
  'conversation.collab.verdict.incomplete': 'Review incomplete',
  'conversation.collab.result_load_failed':
    'The collaboration result could not be loaded. Try again.',
  'conversation.collab.retry_read': 'Retry read',
  'conversation.collab.stage.plan_review': 'Plan review',
  'conversation.collab.stage.plan_review_version': 'Plan review · v{version}',
  'conversation.collab.stage.code_review': 'Code review',
  'conversation.collab.stage.paused': 'Paused',
  'conversation.collab.result_aria': 'Pact collaboration result',
  'conversation.collab.open_plan': 'Open plan',
  'conversation.collab.ended_dot': '· Ended',
  'conversation.collab.ended': 'Ended',
  'conversation.collab.staged_with_draft':
    '{scope} will send together with your draft in Composer below.',
  'conversation.collab.staged_empty':
    '{scope} staged in Composer below — add an optional comment/note or press Send.',

  // CollaborationDocumentView & CurrentPlanPanel
  'conversation.doc.source_changed': 'The document source changed.',
  'conversation.doc.plan_load_failed': 'Plan could not be loaded.',
  'conversation.doc.plan_preparing': 'The plan is still being prepared. Try again.',
  'conversation.doc.view_unavailable': 'The requested document view is unavailable.',
  'conversation.doc.pages_not_contiguous': 'Document pages are not contiguous.',
  'conversation.doc.source_range_unavailable': 'The document source range is unavailable.',
  'conversation.doc.unavailable': 'Document unavailable.',
  'conversation.doc.selected_range_unavailable': 'The selected source range is unavailable.',
  'conversation.doc.selection_source_changed': 'The selection source changed.',
  'conversation.doc.selection_source_incomplete': 'The selection source is incomplete.',
  'conversation.doc.section_load_failed': 'Couldn’t load this section.',
  'conversation.doc.formatting_unavailable': 'Formatting unavailable; full text is shown.',
  'conversation.doc.read_failed': 'Couldn’t read document.',
  'conversation.doc.display_failed': 'Document could not be displayed.',
  'conversation.doc.pages_aria': 'Document pages',
  'conversation.doc.text_source_unavailable': 'The document text source is unavailable.',
  'conversation.doc.text_source_not_contiguous': 'The document text source is not contiguous.',
  'conversation.plan_panel.source_aria': 'Plan source',
  'conversation.plan_panel.current_aria': 'Current plan',
  'conversation.plan_panel.earlier_version': 'Earlier version',
  'conversation.plan_panel.view_latest_aria': 'View latest plan version {version}',
  'conversation.plan_panel.view_latest': 'View latest · v{version}',
  'conversation.plan_panel.restore_aria': 'Restore plan panel',
  'conversation.plan_panel.expand_aria': 'Expand plan panel',
  'conversation.plan_panel.load_failed': 'Couldn’t load the plan.',
  'conversation.plan_panel.loading_aria': 'Loading current plan',
  'conversation.plan_panel.no_plan': 'No plan yet',
  'conversation.plan_panel.unavailable': 'Plan unavailable.',
  'conversation.plan_panel.source_unavailable': 'This plan source is unavailable.',

  // CollaborationQuestionCard
  'conversation.question.save_edit_failed': 'Couldn’t save your edit. Earlier answers are kept.',
  'conversation.question.aria': 'Collaboration questions',
  'conversation.question.needs_input': '{speaker} needs your input',
  'conversation.question.stale_notice': 'These answers belong to an earlier request.',
  'conversation.question.move_to_composer': 'Move to message box',
  'conversation.question.discard_answers': 'Discard answers',
  'conversation.question.choose_multiple': 'Choose any that apply, or write your answer.',
  'conversation.question.choose_single': 'Choose one, or write your answer.',
  'conversation.question.clear_selection': 'Clear selection',
  'conversation.question.answer_context_label': 'Your answer or additional context',
  'conversation.question.no_code_auth': 'Answers do not authorize code changes.',
  'conversation.question.send_answers_title':
    'Sends these answers; your message draft and attachments stay saved.',
  'conversation.question.send_answers': 'Send answers',
  'conversation.question.load_failed': 'The request could not be loaded.',
  'conversation.question.original_unavailable': 'The original request is unavailable.',
  'conversation.question.read_then_answer': 'Read the original request, then answer below.',
  'conversation.question.request_aria': 'Request to answer',
  'conversation.question.loading_request': 'Loading the request…',
  'conversation.question.your_answer': 'Your answer',
  'conversation.question.hide_original': 'Hide original request',
  'conversation.question.read_original': 'Read original request',
  'conversation.question.send_answer': 'Send answer',

  // DelegationProposalBar
  'conversation.delegation.aria': 'Role delegation approval',
  'conversation.delegation.read_only_ask.headline': 'Lead wants to consult {slug}',
  'conversation.delegation.read_only_ask.primary': 'Ask once',
  'conversation.delegation.read_only_ask.secondary': 'Auto-approve in session',
  'conversation.delegation.skip': 'Skip',
  'conversation.delegation.skip_consult_title': 'Skip consultation',
  'conversation.delegation.write.headline': 'Lead wants {slug} to edit files',
  'conversation.delegation.allow_once': 'Allow once',
  'conversation.delegation.continue_once': 'Continue once',
  'conversation.delegation.allow_session': 'Allow {slug} in session',
  'conversation.delegation.decline': 'Decline',
  'conversation.delegation.decline_title': 'Decline edit delegation',
  'conversation.delegation.unconfirmed.headline':
    '{role}’s previous edit run was interrupted before finishing',
  'conversation.delegation.unconfirmed.detail': ' — Confirm to continue editing once: {goal}',
  'conversation.delegation.write_unconfirmed.detail':
    ' — previous edit run was interrupted before finishing; only one-time approval is available: {goal}',
  'conversation.delegation.write_non_git.detail':
    ' — not a Git repo, so edits can’t be undone in Pact: {goal}',
  'conversation.delegation.write_non_git_unconfirmed.detail':
    ' — not a Git repo (no Undo in Pact), and the previous edit run was interrupted before finishing: {goal}',
  'conversation.delegation.write_non_git.primary': 'Allow once without Undo',
  'conversation.delegation.limit_write.headline': '{limit} edit delegations reached',
  'conversation.delegation.limit_write.detail': ' — Lead wants {slug} to {goal}',
  'conversation.delegation.limit_write_unconfirmed.detail':
    ' — {slug}’s previous edit run was interrupted before finishing; only one-time approval is available: {goal}',
  'conversation.delegation.limit_write_non_git.detail':
    ' — not a Git repo (no Undo); only one-time approval is available for {slug}: {goal}',
  'conversation.delegation.limit_write_non_git_unconfirmed.detail':
    ' — {slug} is not in a Git repo (no Undo), and its previous edit run was interrupted before finishing: {goal}',
  'conversation.delegation.no_limit_session': 'No limit in this session',
  'conversation.delegation.skip_finish_title': 'Skip and let Lead finish',
  'conversation.delegation.starting': 'Starting…',

  // ReviewFindingsCard & ActiveReviewDock
  'conversation.findings.scope.update_plan_all': 'Update plan · all {count}',
  'conversation.findings.scope.fix_all': 'Fix all {count}',
  'conversation.findings.scope.selected_count': '{count} selected',
  'conversation.findings.scope.update_plan_ids': 'Update plan · {ids}',
  'conversation.findings.scope.fix_ids': 'Fix {ids}',
  'conversation.findings.send.update_plan': 'Update plan ({count})',
  'conversation.findings.send.fix_count': 'Fix {count}',
  'conversation.findings.severity.critical': 'Critical',
  'conversation.findings.severity.high': 'High',
  'conversation.findings.severity.medium': 'Medium',
  'conversation.findings.severity.low': 'Low',
  'conversation.findings.dispatch.all_count': 'All {total}',
  'conversation.findings.dispatch.of_count': '{selected} of {total}',
  'conversation.findings.dispatch.fixing_all': 'Fixing all {total}…',
  'conversation.findings.dispatch.fixing_of': 'Fixing {selected} of {total}…',
  'conversation.findings.dispatch.sent_to_fix': '{target} sent to fix',
  'conversation.findings.dispatch.fix_stopped': '{target} · fix stopped',
  'conversation.findings.dispatch.fix_interrupted': '{target} · fix interrupted',
  'conversation.findings.badge.not_selected': 'Not selected',
  'conversation.findings.badge.fixing': 'Fixing…',
  'conversation.findings.badge.sent_to_fix': 'Sent to fix',
  'conversation.findings.badge.fix_stopped': 'Fix stopped',
  'conversation.findings.badge.fix_interrupted': 'Fix interrupted',
  'conversation.findings.load_failed': 'Review findings could not be loaded.',
  'conversation.findings.banner.superseded_changes':
    'Workspace files changed after this review. Clicking Modified anchors opens live files without guessing shifted line numbers.',
  'conversation.findings.banner.worktree_removed':
    'Worktree removed. Original findings remain readable; jump and comment actions are unavailable.',
  'conversation.findings.banner.superseded_restore':
    'Superseded by checkpoint restore. Original findings remain readable.',
  'conversation.findings.select_aria': 'Select {id}: {title}',
  'conversation.findings.modified': 'Modified',
  'conversation.findings.comment_count': {
    one: '{count} comment',
    other: '{count} comments',
  },
  'conversation.findings.comment_cta': 'Comment',
  'conversation.findings.invalid_path': 'Invalid file path',
  'conversation.findings.plan_level': 'Plan-level finding',
  'conversation.findings.invalid_path_jump': 'Invalid file path · Jump unavailable',
  'conversation.findings.loading': {
    one: 'Loading {count} review finding…',
    other: 'Loading {count} review findings…',
  },
  'conversation.findings.meta.top': 'Top {count}',
  'conversation.findings.meta.top_unparsed': 'Top {count} · {dropped} unparsed',
  'conversation.findings.meta.unparsed': '{dropped} unparsed',
  'conversation.findings.fix_prefix': 'Fix:',
  'conversation.findings.summary': {
    one: '{count} finding · {blocking} blocking',
    other: '{count} findings · {blocking} blocking',
  },
  'conversation.findings.group.blocking': 'Blocking',
  'conversation.findings.group.suggestions': 'Suggestions',
  'conversation.findings.filter.all_shown': 'All shown',
  'conversation.findings.filter.all': 'All',
  'conversation.findings.filter.none': 'None',
  'conversation.findings.dock.aria': 'Unresolved review findings',
  'conversation.findings.dock.summary': {
    one: 'Unresolved review · {count} finding ({blocking} blocking)',
    other: 'Unresolved review · {count} findings ({blocking} blocking)',
  },
  'conversation.findings.dock.showing_of': 'Showing {shown} of {total}',
  'conversation.findings.dock.truncated': '{dropped} truncated',
  'conversation.findings.dock.no_plan_update': 'No plan update yet',
  'conversation.findings.dock.no_code_changes': 'No code changes yet',
  'conversation.findings.dock.update_plan_actor': 'Update plan · {actor}',
  'conversation.findings.dock.fix_all_actor': 'Fix all · {actor}',

  // NativePermissionCard, NativeInputCard & useNativeInteractionDetails
  'conversation.native_details.timeout': 'Timed out loading details. Try again.',
  'conversation.native_details.load_failed': 'Couldn’t load details. Try again.',
  'conversation.native_details.inactive': 'This request is no longer active.',
  'conversation.native_permission.aria': '{agent} permission request',
  'conversation.native_permission.confirm_heading': 'Confirm {agent} permission change',
  'conversation.native_permission.needs_approval': '{agent} needs approval',
  'conversation.native_permission.role_needs_approval': '{role} ({agent}) needs approval',
  'conversation.native_permission.role_confirm_heading':
    'Confirm {role} ({agent}) permission change',
  'conversation.native_permission.loading': 'Loading request details…',
  'conversation.native_permission.unavailable': 'Request details unavailable',
  'conversation.native_permission.confirm_scope_aria': 'Confirm native permission scope',
  'conversation.native_permission.back': 'Back',
  'conversation.native_permission.confirm_action': 'Confirm native action',
  'conversation.native_input.needs_auth': '{speaker} needs authorization',
  'conversation.native_input.needs_input': '{speaker} needs your input',
  'conversation.native_input.submit_failed':
    'Couldn’t submit your response. Check your entries and try again.',
  'conversation.native_input.send_failed': 'Couldn’t send your response. Try again.',
  'conversation.native_input.open_url_failed': 'Couldn’t open the sign-in page.',
  'conversation.native_input.other_answer': 'Other answer',
  'conversation.native_input.other_answer_aria': '{label}: other answer',
  'conversation.native_input.choose_answer': 'Choose an answer',
  'conversation.native_input.write_own_answer': 'Or write your own answer',
  'conversation.native_input.aria': '{agent} native input',
  'conversation.native_input.loading': 'Loading native request…',
  'conversation.native_input.signin_browser': 'Sign-in happens in your browser.',
  'conversation.native_input.view_url': 'View sign-in URL',
  'conversation.native_input.open_browser': 'Open in browser',
  'conversation.native_input.submit_answers': 'Submit answers',
  'conversation.native_input.submit_details': 'Submit details',

  // SessionFork
  'conversation.fork.mode.native': 'Native',
  'conversation.fork.mode.ask': 'Ask',
  'conversation.fork.mode.auto': 'Auto',
  'conversation.fork.mode.full': 'Full access',
  'conversation.fork.state.ready': 'Ready',
  'conversation.fork.state.initializing': 'Initializing…',
  'conversation.fork.state.needs_confirmation': 'Needs confirmation',
  'conversation.fork.complete_setup': 'Complete setup',
  'conversation.fork.finish_setup': 'Finish fork setup',
  'conversation.fork.sidebar_not_updated':
    'The forked session was created, but the sidebar didn’t update. Try creating again to reload it.',
  'conversation.fork.unexpected_prepare': 'Unexpected fork preparation.',
  'conversation.fork.check_history_failed':
    'Couldn’t check agent history. Close this dialog and try again.',
  'conversation.fork.no_native_history':
    '{agent} has no confirmed native history at this message. The Lead Agent needs native history before a fork can be created.',
  'conversation.fork.unexpected_create': 'Unexpected fork creation result.',
  'conversation.fork.status_unconfirmed':
    'Fork status wasn’t confirmed. Retrying uses the same fork and won’t create a duplicate.',
  'conversation.fork.heading': 'Fork conversation',
  'conversation.fork.description':
    'Copies conversation history up to this reply and shares current project files. Your original session stays unchanged.',
  'conversation.fork.description_worktree':
    'Copies conversation history up to this reply and restores project code into a new isolated worktree. Your original session stays unchanged.',
  'conversation.fork.workspace_legend': 'Workspace files for the forked session',
  'conversation.fork.workspace_main_title': 'Main directory',
  'conversation.fork.workspace_main_desc': 'Share current files in the main directory.',
  'conversation.fork.workspace_worktree_title': 'Isolated worktree',
  'conversation.fork.workspace_worktree_desc':
    'Restore project code up to this reply without affecting main directory changes.',
  'conversation.fork.workspace_reason_no_code_changes':
    'This reply has no recorded code changes to restore.',
  'conversation.fork.workspace_reason_snapshot_expired':
    'The earlier code snapshot for this reply has been cleaned up.',
  'conversation.fork.workspace_reason_snapshot_incomplete':
    'The code snapshot for this reply is incomplete.',
  'conversation.fork.workspace_reason_non_git': 'Requires a Git repository project.',
  'conversation.fork.workspace_reason_source_in_worktree':
    'This session already runs in an isolated worktree.',
  'conversation.fork.workspace_reason_base_commit_unavailable':
    'The base Git commit for this snapshot is no longer available.',
  'conversation.fork.workspace_active_notice':
    '{count} isolated worktrees are currently active in this project. Archive finished branches when done to save disk space.',
  'conversation.fork.checking_history': 'Checking agent history…',
  'conversation.fork.native_model': 'Native model',
  'conversation.fork.native_effort': 'Native effort',
  'conversation.fork.creating': 'Creating…',
  'conversation.fork.create_full': 'Create fork with Full access',
  'conversation.fork.create': 'Create fork',
  'conversation.fork.setup_unconfirmed': 'Setup wasn’t confirmed. Click Check status to verify.',
  'conversation.fork.recovery_aria': 'Native fork confirmation',
  'conversation.fork.recovery_desc':
    'Conversation history is ready. Sending unlocks once both agents finish setup.',

  // SessionWarningCard
  'conversation.warning.request_failed': 'Couldn’t send that request. Try again.',
  'conversation.warning.background_aria': 'Background work',
  'conversation.warning.recovery_aria': 'Session notice',

  // TaskReplacementConfirmation
  'conversation.replacement.start_failed':
    'The new task could not be started. Your draft is preserved.',
  'conversation.replacement.title_queue': 'Queue a new task?',
  'conversation.replacement.title_replace': 'Replace the current task?',
  'conversation.replacement.cancel_aria': 'Cancel task replacement',
  'conversation.replacement.current_task': 'Current task · /{kind}',
  'conversation.replacement.running_unreviewed':
    '{actor} finishes this response first. Current changes won’t be reviewed.',
  'conversation.replacement.running_end':
    '{actor} finishes this response first. The current task will end.',
  'conversation.replacement.replace_desc':
    'Replacing this task ends the current workflow. Your chat history stays saved.',
  'conversation.replacement.keep_current': 'Keep current task',
  'conversation.replacement.queueing': 'Queueing…',
  'conversation.replacement.queue_new': 'Queue new task',
  'conversation.replacement.replace_start': 'Replace and start /{command}',

  // CheckpointRestoreModal
  'conversation.checkpoint.action.modify': 'Modify',
  'conversation.checkpoint.action.restore': 'Restore',
  'conversation.checkpoint.action.delete': 'Delete',
  'conversation.checkpoint.impact.modified': '{count} modified',
  'conversation.checkpoint.impact.restored': '{count} restored',
  'conversation.checkpoint.impact.deleted': '{count} deleted',
  'conversation.checkpoint.unavailable': 'Checkpoint restore is unavailable.',
  'conversation.checkpoint.inspect_failed':
    'Couldn’t inspect this checkpoint right now. Try again.',
  'conversation.checkpoint.restore_fork_unavailable': 'Restore and fork is unavailable.',
  'conversation.checkpoint.restore_failed': 'Couldn’t complete the restore request. Try again.',
  'conversation.checkpoint.prepare_fork_failed': 'Could not prepare fork.',
  'conversation.checkpoint.create_fork_failed': 'Could not create fork.',
  'conversation.checkpoint.create_fork_retry':
    'Couldn’t create the forked session. Try again or stay in this session.',
  'conversation.checkpoint.title.revert_all': 'Revert all session changes?',
  'conversation.checkpoint.title.undo_restore': 'Undo last restore?',
  'conversation.checkpoint.title.restore': 'Restore files to this point?',
  'conversation.checkpoint.cta.restoring_forking': 'Restoring & forking…',
  'conversation.checkpoint.cta.restore_fork': 'Restore & fork',
  'conversation.checkpoint.cta.revert_all': 'Revert all changes',
  'conversation.checkpoint.cta.restore_files': 'Restore files',
  'conversation.checkpoint.checking_files': 'Checking files to update…',
  'conversation.checkpoint.finishing_fork':
    'Files restored and safety snapshot saved. Finishing native fork…',
  'conversation.checkpoint.partial_title': 'Files were restored, but forking failed',
  'conversation.checkpoint.partial_desc':
    'A safety snapshot was saved, and both agents will be notified automatically if you stay in this session.',
  'conversation.checkpoint.before_session': 'Before this session started',
  'conversation.checkpoint.before_session_desc':
    'Reverts every file changed in this session back to its original state.',
  'conversation.checkpoint.safety_snapshot': 'Safety snapshot',
  'conversation.checkpoint.safety_snapshot_time': 'Safety snapshot · saved at {time}',
  'conversation.checkpoint.safety_desc_forked':
    'Only workspace files in this session will be restored to the state before the last restore. Any forked session remains unchanged.',
  'conversation.checkpoint.safety_desc':
    'Returns your workspace files to the exact state right before the last restore.',
  'conversation.checkpoint.already_matches': 'Workspace files already match this checkpoint.',
  'conversation.checkpoint.files_to_update': 'Files to update on disk',
  'conversation.checkpoint.showing_first': 'Showing the first {shown} of {total} files.',
  'conversation.checkpoint.safety_auto_note':
    'A safety snapshot is saved automatically. Agents are notified of restored files on your next message.',
  'conversation.checkpoint.also_fork': 'Also fork to a new session',
  'conversation.checkpoint.also_fork_desc':
    'Start a new session from this reply so agent memory matches the restored files. Original session stays unchanged.',
  'conversation.checkpoint.fork_unavailable': 'Forking is unavailable at this checkpoint.',
  'conversation.checkpoint.inherits_full_access': 'New session inherits Full access for {agents}.',
  'conversation.checkpoint.stay_here': 'Stay here',
  'conversation.checkpoint.retrying': 'Retrying…',
  'conversation.checkpoint.retry_fork': 'Retry fork',

  // Conversation actions notices (useConversationActions)
  'conversation.actions.stale_answers':
    'Saved answers belong to an earlier request. Keep them in your message or discard them before answering the current questions.',
  'conversation.actions.saved_input_blocked':
    'This saved input cannot be sent in this context. Your draft was kept.',
  'conversation.actions.wait_images':
    'Wait for images to finish preparing, or remove an image that could not be added.',
  'conversation.actions.confirm_previous':
    'Confirm the previous message before sending different content.',
  'conversation.actions.send_cancelled_timeout':
    'Sending was cancelled or timed out. Your draft was kept.',
  'conversation.actions.send_start_failed':
    'Couldn’t start sending this message. Your draft was kept.',
  'conversation.actions.send_append_failed':
    'Couldn’t send all of this message. Your draft was kept.',
  'conversation.actions.send_seal_failed':
    'Couldn’t finish sending this message. Your draft was kept.',
  'conversation.actions.send_cancelled': 'Sending was cancelled. Your draft was kept.',
  'conversation.actions.native_check_failed':
    "Pact couldn't check the Agent's Native Session. Your draft is still here.",
  'conversation.actions.context_too_large':
    'The full context is too large to send. Your draft is still here.',
  'conversation.actions.context_unavailable':
    "Pact couldn't load the required context. Your draft is still here.",
  'conversation.actions.message_queued':
    "Your message is queued until the current Agent's work finishes.",
  'conversation.actions.send_failed': 'The message could not be sent.',
  'conversation.actions.undo_failed': 'Undo could not finish.',
  'conversation.actions.permission_not_delivered':
    'The permission decision could not be delivered. Nothing was approved.',
  'conversation.actions.native_response_failed': 'The native response could not be delivered.',
  'conversation.actions.delegation_failed':
    'The delegation decision could not be delivered. Try again.',
  'conversation.actions.policy_update_failed':
    'The session policy could not be updated. Try again.',
  'conversation.actions.restore_receipt_unavailable':
    'The original restoration receipt is unavailable. Your current draft was kept.',
  'conversation.actions.recovery_still_available': 'Input recovery is still available.',
  'conversation.actions.sync_already_sent':
    'Your previous message was already sent to the main chat. Send again if you also want to send your edits.',
  'conversation.actions.sync_verify_failed':
    'Could not verify whether your previous message finished sending. Try again.',
  'conversation.actions.sync_unconfirmed':
    'Your previous message to the main chat has not finished confirming yet. Wait a moment or retry sending it before sending a different message.',
  'conversation.actions.sync_capacity':
    'Too many side chats have unconfirmed messages waiting for verification. Retry or wait for one to finish.',
  'conversation.actions.sync_failed': 'The message could not be sent to the main chat.',
  'conversation.actions.comments_refresh_failed':
    'Comment drafts could not be refreshed. Your input is kept.',
  'conversation.actions.comments_refreshed_add':
    'Comment drafts refreshed. Your input is kept; review it and add again.',
  'conversation.actions.comments_refreshed_remove':
    'Comment drafts refreshed. Review the updated draft before removing it.',
  'conversation.actions.comment_refresh_failed_short': 'Comment refresh failed.',
  'conversation.actions.comment_save_failed': 'The Comment draft could not be saved.',
  'conversation.actions.comment_remove_failed': 'The Comment draft could not be removed.',
  'conversation.actions.queue_action_unconfirmed_check':
    'The queue action could not be confirmed. Check its status before trying again.',
  'conversation.actions.queue_action_unconfirmed': 'The queue action could not be confirmed.',
  'conversation.actions.return_cancelled_timeout':
    'Returning the message was cancelled or timed out. The message remains available to restore.',
  'conversation.actions.return_unconfirmed':
    'The returned message could not be confirmed. Refresh its status before restoring it.',
  'conversation.actions.restore_cancelled_timeout':
    'Message restoration was cancelled or timed out.',
  'conversation.actions.return_changed':
    'The returned message changed or could not load. Try restoring it again.',
  'conversation.actions.return_routing_changed':
    'The returned message routing changed while loading.',
  'conversation.actions.return_comments_stalled': 'The returned Comments did not advance.',
  'conversation.actions.return_cursor_stalled': 'The returned Comment cursor did not advance.',
  'conversation.actions.return_drafts_changed':
    'The returned message or Comment drafts changed while loading.',
  'conversation.actions.return_claim_unconfirmed':
    'The original restoration could not be confirmed. Your draft was kept.',
  'conversation.actions.return_still_available':
    'The returned message remains available to restore.',
  'conversation.actions.input_restore_timeout': 'Input restoration was cancelled or timed out.',
  'conversation.actions.invalid_returned_page': 'Invalid returned input page.',
  'conversation.actions.prev_input_available': 'The previous input remains available to restore.',
  'conversation.actions.stop_failed': 'The Run could not be stopped.',

  // Unified @ mention (roles + terminals + workspace files)
  'conversation.mention.roles_group': 'Roles',
  'conversation.mention.conversations_group': 'Context',
  'conversation.mention.conversations_label': 'Conversations',
  'conversation.mention.conversations_desc': 'Reference a past session’s plan and context',
  'conversation.mention.conversations_back_aria': 'Back to @ menu',
  'conversation.mention.conversations_search_placeholder': 'Search conversations…',
  'conversation.mention.conversations_search_aria': 'Search past conversations',
  'conversation.mention.conversations_current_project': 'Current project',
  'conversation.mention.conversations_other_projects': 'Other projects',
  'conversation.mention.conversations_empty': 'No matching conversations',
  'conversation.mention.conversations_empty_initial': 'No past conversations yet',
  'conversation.mention.conversations_error': 'Could not load conversations.',
  'conversation.mention.conversations_hint': '↑↓ Navigate · Enter Select · Backspace Back',
  'conversation.mention.files_label': 'Files',
  'conversation.mention.files_desc': 'Reference a workspace file or path',
  'conversation.mention.files_search_placeholder': 'Search files…',
  'conversation.mention.files_search_aria': 'Search workspace files',
  'conversation.mention.files_empty': 'No matching workspace files',
  'conversation.mention.files_error': 'Could not load workspace files.',
  'conversation.mention.files_hint': '↑↓ Navigate · Enter Insert · Backspace Back',
  'conversation.mention.matching_files_group': 'Matching files',
  'conversation.mention.file_mentioned': 'Mentioned',
  'conversation.mention.retry': 'Retry',
  'conversation.mention.conversations_messages_count': {
    one: '{count} msg',
    other: '{count} msgs',
  },
  'conversation.conversation_attachment.chips_aria': 'Referenced conversations',
  'conversation.conversation_attachment.max_attached':
    'Up to {max} referenced conversations per message.',
  'conversation.conversation_attachment.attached': 'Attached',
  'conversation.conversation_attachment.preview_title': '{title} · Conversation snapshot',
  'conversation.conversation_attachment.preview_aria': 'Preview {title} context',
  'conversation.conversation_attachment.preview_loading': 'Loading conversation context…',
  'conversation.conversation_attachment.preview_unavailable':
    'Conversation context is no longer available.',
  'conversation.conversation_attachment.open_session': 'Open session',
  'conversation.conversation_attachment.remove_aria': 'Remove {title}',
  'conversation.conversation_attachment.toggle_aria': 'Toggle {title} context',
  'conversation.conversation_attachment.truncated_badge': 'Excerpt',
  'conversation.conversation_attachment.included_of_total': '{included} of {total} msgs',
  'conversation.conversation_attachment.omitted_earlier': {
    one: '{count} earlier message omitted',
    other: '{count} earlier messages omitted',
  },
  'conversation.conversation_attachment.plan_badge': 'Plan v{version}',
  'conversation.conversation_attachment.empty_excerpt': 'No visible message excerpt.',
  'conversation.mention.terminals_group': 'Terminals (current project)',
  'conversation.mention.files_group': 'Files',
  'conversation.mention.searching': 'Searching…',
  'conversation.mention.empty': 'No matching roles, terminals, or files',
  'conversation.mention.limit_reached': 'Up to {max} file references per message.',
  'conversation.mention.open_file_aria': 'Open {path}',
  'conversation.mention.status_modified': 'Modified',
  'conversation.mention.status_added': 'Added',
  'conversation.mention.status_renamed': 'Renamed',
  'conversation.mention.status_deleted': 'Deleted',
  'conversation.composer.mention_menu_aria': 'Roles, terminals, and files',
  'conversation.composer.mention_button_aria': 'Mention role, terminal, or file (@)',
  'conversation.terminal.chips_aria': 'Attached terminals',
  'conversation.terminal.max_attached': 'Up to {max} terminals per message.',
  'conversation.terminal.running': 'Running',
  'conversation.terminal.idle': 'Idle',
  'conversation.terminal.attached': 'Attached',
  'conversation.terminal.closed_snapshot': 'Tab closed · snapshot kept',
  'conversation.terminal.truncated_tail': 'Tail 8 KiB',
  'conversation.terminal.preview_title': '{title} · Captured output preview',
  'conversation.terminal.preview_aria': 'Preview {title} output',
  'conversation.terminal.preview_loading': 'Reading terminal output…',
  'conversation.terminal.preview_empty': 'No output captured yet.',
  'conversation.terminal.preview_unavailable': 'Terminal output is unavailable.',
  'conversation.terminal.focus_terminal': 'Focus terminal',
  'conversation.terminal.remove_aria': 'Remove {title}',
  'conversation.terminal.toggle_snapshot_aria': 'Toggle {title} output',
  'conversation.terminal.snapshot_empty': 'Empty output',
  'conversation.terminal.attach_context': 'Attach context',
  'conversation.terminal.attach_context_aria': 'Attach terminal context to Composer',
  'conversation.permission.writable_roles': 'Writable roles',

  // Context & multi-role usage observability (4A)
  'conversation.usage.trigger_aria': 'Context and usage: {summary}',
  'conversation.usage.popover_aria': 'Session context and usage',
  'conversation.usage.context_title': '{role} context',
  'conversation.usage.used_only': '{used} used',
  'conversation.usage.compacted': 'Context compacted',
  'conversation.usage.near_limit': 'Near limit',
  'conversation.usage.fork_session': 'Fork session',
  'conversation.usage.roles_heading': 'Session total',
  'conversation.usage.total_tokens': '{total} tokens',
  'conversation.usage.cache_hit': '{percent}% cache hit',
  'conversation.usage.runs_count': {
    one: '{count} run',
    other: '{count} runs',
  },
  'conversation.usage.compaction_tick_title': '~80% auto-compaction mark',

  // Loop circuit breaker (4B)
  'conversation.breaker.aria': 'Loop protection',
  'conversation.breaker.paused_badge': 'Auto-paused',
  'conversation.breaker.repeat_tool': 'Repeated {tool} ({count}x)',
  'conversation.breaker.repeat_tool_by_role': '{role} · Repeated {tool} ({count}x)',
  'conversation.breaker.repeat_error': 'Repeated errors ({count}x)',
  'conversation.breaker.repeat_error_by_role': '{role} · Repeated errors ({count}x)',
  'conversation.breaker.repeat_delegation': 'Repeated {role} failures ({count}x)',
  'conversation.breaker.repeat_generic': 'Repeated action ({count}x)',
  'conversation.breaker.repeat_generic_by_role': '{role} · Repeated action ({count}x)',
  'conversation.breaker.mild.repeat_error': '{count} consecutive actions failed, still trying…',
  'conversation.breaker.mild.repeat_error_by_role':
    '{role} · {count} consecutive actions failed, still trying…',
  'conversation.breaker.mild.same_error': 'Same action failed {count}x, still trying…',
  'conversation.breaker.mild.same_error_by_role':
    '{role} · Same action failed {count}x, still trying…',
  'conversation.breaker.escalated.same_error': 'Possible loop: same action failed {count}x',
  'conversation.breaker.escalated.same_error_by_role':
    '{role} · Possible loop: same action failed {count}x',
  'conversation.breaker.escalated.repeat_error':
    'Possible loop: {count} consecutive actions failed',
  'conversation.breaker.escalated.repeat_error_by_role':
    '{role} · Possible loop: {count} consecutive actions failed',
  'conversation.breaker.escalated.repeat_tool': 'Possible loop: repeated {tool} ({count}x)',
  'conversation.breaker.escalated.repeat_tool_by_role':
    '{role} · Possible loop: repeated {tool} ({count}x)',
  'conversation.breaker.paused.same_error': 'Same action failed {count}x',
  'conversation.breaker.paused.same_error_by_role': '{role} · Same action failed {count}x',
  'conversation.breaker.hint_redirect': 'Type below to redirect',
  'conversation.breaker.hint_paused_continue': 'Send a new message below to continue',
  'conversation.breaker.ignore_aria': 'Ignore for 10 minutes',
  'conversation.breaker.dismiss_aria': 'Dismiss alert',
  'conversation.breaker.action.steer': 'Steer',
  'conversation.breaker.action.ignore': 'Ignore',
  'conversation.breaker.action.continue': 'Continue',
  'conversation.breaker.action.stop': 'Stop',
  'conversation.breaker.action.dismiss': 'Dismiss',
  'conversation.breaker.auto_pause': 'Auto-pause',
  'conversation.breaker.auto_pause_title': 'Pause automatically when a loop repeats',
  'conversation.breaker.action_failed': 'Couldn’t update loop protection. Try again.',

  // Composer role trigger & upward roster popover (4E)
  'conversation.composer.roster_aria': 'Session roles',
  'conversation.composer.roster_more_aria': 'Show all {count} roles',
  'conversation.composer.roster_more_roles': {
    one: '+{count} role',
    other: '+{count} roles',
  },
  'conversation.composer.roster_default_model': 'Default',
  'conversation.composer.roster_edit_aria': 'Session settings',
  'conversation.composer.roster_edit_short': 'Edit',
  'conversation.composer.roster_popover_aria': 'All configured roles',
  'conversation.composer.roster_insert_hint': 'Click any @role to insert into input',
  'conversation.composer.roster_insert_role_aria': 'Insert @{slug} into input',
  'conversation.composer.lead_switch_cli': 'Switch CLI…',
  'conversation.composer.lead_switch_cli_aria': 'Switch CLI in Session settings',
  'conversation.composer.lead_active_run_notice':
    'Current reply keeps its settings. New settings apply next turn.',
  'conversation.composer.lead_model_saving': 'Saving…',
  'conversation.composer.lead_models_unavailable': 'Model list unavailable.',
  'conversation.composer.lead_cli_default': 'CLI default',
  'conversation.composer.lead_effort_none': 'Effort: —',
  'conversation.composer.lead_effort_fixed': 'Effort: Fixed',
  'conversation.composer.lead_effort_default': 'Effort: Default',

  // Rich message media & sandboxed previews (Module 5A)
  'message.preview.tab_preview': 'Preview',
  'message.preview.tab_code': 'Code',
  'message.preview.expand_aria': 'Expand in side pane',
  'message.preview.expand_title': 'Expand in side pane',
  'message.preview.copy_code': 'Copy',
  'message.preview.copied_code': 'Copied',
  'message.preview.too_large': 'Preview unavailable (payload exceeds 1 MiB)',
  'message.preview.render_error': 'Unable to render preview',
  'message.preview.streaming': 'Preview available when message finishes',
  'message.preview.paused_offscreen': 'Preview paused offscreen',
  'message.preview.kind_html': 'HTML Preview',
  'message.preview.kind_mermaid': 'Mermaid Diagram',
  'message.preview.kind_chart': 'Chart',
  'message.preview.kind_svg': 'SVG Graphic',
  'message.preview.open_html_preview': 'Preview',
  'message.preview.close_aria': 'Close preview',
  'message.preview.alert_note': 'Note',
  'message.preview.alert_tip': 'Tip',
  'message.preview.alert_important': 'Important',
  'message.preview.alert_warning': 'Warning',
  'message.preview.alert_caution': 'Caution',
  'message.preview.image_loading': 'Loading image…',
  'message.preview.image_unavailable': 'Image preview unavailable',
  'message.preview.image_open_aria': 'Inspect image {name}',
  'message.preview.image_open_panel_aria': 'Open {name} in side panel',
  'message.preview.image_open_panel_title': 'Open in panel',
  'message.preview.image_fullscreen_title': 'Full screen',

  // Cross-session provenance & Lead session control receipts
  'conversation.cross_session.from': 'From {source}',
  'conversation.cross_session.deleted_title': 'Original session was deleted',
  'conversation.cross_session.open_source_title': 'Open {title}',
  'conversation.session_control.verb.send': 'Sent to',
  'conversation.session_control.verb.create': 'Created session',
  'conversation.session_control.verb.organize': 'Organized',
  'conversation.session_control.verb.enter_worktree': 'Switched to worktree',
  'conversation.session_control.verb.exit_worktree': 'Switched back to Main',
  'conversation.session_control.enter_worktree_base': 'from {base}',
  'conversation.session_control.enter_worktree_copied': {
    one: '{count} change carried over',
    other: '{count} changes carried over',
  },
  'conversation.session_control.exit_worktree_from': 'from {branch}',
  'conversation.session_control.exit_worktree_cleaned': 'Worktree folder removed',
  'conversation.session_control.exit_worktree_preserved': 'Worktree preserved',
  'conversation.session_control.detail.enter_worktree_context':
    'Conversation context carries over automatically.',
  'conversation.session_control.detail.exit_worktree_context':
    'Conversation context carries over automatically to the Main directory.',
  'conversation.session_control.status.paused': 'Waiting for review',
  'conversation.session_control.worktree_branch': 'Worktree · {branch}',
  'conversation.session_control.worktree_attached': 'Worktree',
  'conversation.session_control.change.renamed': 'Renamed',
  'conversation.session_control.change.pinned': 'Pinned',
  'conversation.session_control.change.unpinned': 'Unpinned',
  'conversation.session_control.change.moved_group': 'Moved to {group}',
  'conversation.session_control.change.moved_group_generic': 'Moved to group',
  'conversation.session_control.change.removed_from_group': 'Removed from group',
  'conversation.session_control.detail.starter_prompt': 'Starter message',
  'conversation.session_control.detail.renamed_from_to': 'Renamed from “{from}” to “{to}”',
  'conversation.session_control.detail.paused_notice':
    'Queued in the target session for user review before running.',
  'conversation.session_control.open_session': 'Open session',
  'conversation.session_control.receipts_aria': 'Session actions',

  // Non-Lead handoff proposal bar (Module C)
  'conversation.lead_handoff.aria': 'Ask Lead to handle session action',
  'conversation.lead_handoff.title.send': 'Send to “{target}”',
  'conversation.lead_handoff.title.create': 'New session “{target}”',
  'conversation.lead_handoff.title.organize': 'Organize “{target}”',
  'conversation.lead_handoff.action': 'Ask Lead',
  'conversation.lead_handoff.sending': 'Sending to Lead…',
  'conversation.lead_handoff.show_full': 'Show full draft',
  'conversation.lead_handoff.hide_full': 'Collapse draft',
  'conversation.lead_handoff.dismiss_aria': 'Dismiss suggestion',
  'conversation.lead_handoff.message.send':
    'Please send the following message to “{target}”:\n\n{draft}',
  'conversation.lead_handoff.message.create':
    'Please create a new session for “{target}” with the following instructions:\n\n{draft}',
  'conversation.lead_handoff.message.organize': 'Please organize “{target}” as follows:\n\n{draft}',

  // Phase 3: Linked worktree live cards, composer approval dock & right-pane detail
  'conversation.linked_worktree.status.running': 'Running',
  'conversation.linked_worktree.status.needs_approval': 'Needs approval',
  'conversation.linked_worktree.status.done': 'Done',
  'conversation.linked_worktree.status.merged': 'Merged',
  'conversation.linked_worktree.status.archived': 'Archived',
  'conversation.linked_worktree.status.failed': 'Failed',
  'conversation.linked_worktree.status.idle': 'Ready',
  'conversation.linked_worktree.status.interrupted': 'Stopped',
  'conversation.linked_worktree.inspect_aria': 'Inspect {title} in side pane',
  'conversation.linked_worktree.approval_dock_aria': 'Pending background session approval',
  'conversation.linked_worktree.approval_dock_title': '{title} · Needs approval',
  'conversation.linked_worktree.approval_loading': 'Loading approval details…',
  'conversation.linked_worktree.approval_unavailable':
    'Open this session to review and approve the pending action.',
  'conversation.linked_worktree.approval_confirm_action': 'Confirm',
  'conversation.linked_worktree.approval_cancel': 'Cancel',
  'conversation.linked_worktree.approve_once': 'Approve once',
  'conversation.linked_worktree.deny': 'Deny',
  'conversation.linked_worktree.close_aria': 'Close linked session panel',
  'conversation.linked_worktree.open_full_session': 'Open session',
  'conversation.linked_worktree.pending_approval_banner':
    'Waiting for approval (approve or deny above the composer)',
  'conversation.linked_worktree.diff_loading': 'Loading workspace changes…',
  'conversation.linked_worktree.diff_empty': 'No uncommitted file changes yet.',
  'conversation.linked_worktree.diff_files_heading': 'Changed files',
  'conversation.linked_worktree.summary_heading': 'Latest update',
  'conversation.linked_worktree.steer_placeholder':
    'Send a mid-run course correction (keeps reasoning intact)…',
  'conversation.linked_worktree.steer_send': 'Steer',
  'conversation.linked_worktree.steer_sent': 'Sent course correction to {title}.',
  'conversation.linked_worktree.steer_failed': 'Could not steer this running session.',
  'conversation.linked_worktree.commit_changes': 'Commit changes',
  'conversation.linked_worktree.merge_into': 'Squash merge into {branch}',
  'conversation.linked_worktree.archive_and_clean': 'Archive & clean worktree',
  'conversation.linked_worktree.merged_ready_note':
    'Squash-merged cleanly. Ready to archive and remove worktree.',
  'conversation.linked_worktree.archived_note': 'Worktree archived and cleaned.',
  'conversation.linked_worktree.reply_delivered': 'Reported back to Lead',

  // Lead run live & archived progress checklist
  'conversation.progress.aria': 'Progress checklist',
  'conversation.progress.heading': 'Progress steps',
  'conversation.progress.all_done': 'All steps completed',
  'conversation.progress.incomplete': 'Some steps did not complete',
  'conversation.progress.toggle_aria': 'Toggle progress checklist',
  'conversation.progress.log_summary': 'Progress steps · {completed}/{total}',

  // Background work, single-writer queue & self-healing notices
  'conversation.issue.background_working.title': 'Working in background',
  'conversation.issue.background_working_incomplete.title':
    'Reply incomplete · Working in background',
  'conversation.issue.background_working_unstoppable.reason':
    'This provider does not expose a Stop target for this background task.',
  'conversation.issue.background_stopping.title': 'Stopping background work…',
  'conversation.issue.background_checking.title': 'Checking…',
  'conversation.issue.background_stop_unconfirmed.title': 'Stop not confirmed',
  'conversation.issue.background_stop_unconfirmed_active.reason':
    'Stop was not confirmed. Background work is still reported.',
  'conversation.issue.background_stop_unconfirmed.reason':
    'Pact could not confirm whether the background task ended.',
  'conversation.issue.background_unknown.title': 'Background task status unknown',
  'conversation.issue.background_unknown_incomplete.title':
    'Background task status unknown · Reply incomplete',
  'conversation.issue.background_unknown_restarted.reason':
    'Pact restarted before confirming whether the earlier background task finished.',
  'conversation.issue.background_unknown.reason':
    'Pact could not confirm whether the earlier background task finished.',
  'conversation.issue.session_checking.title': 'Checking {agent} session',
  'conversation.issue.task_stopped.title': '{agent} task stopped',
  'conversation.issue.task_stopped.reason': 'This task was stopped. You can continue below.',
  'conversation.notice.empty_completed_reply':
    'The previous turn finished without a visible reply. Session context is kept — send a message to continue.',
  'conversation.notice.interrupted_network':
    'Connection interrupted before a complete reply arrived. Session context is kept — send a message to continue.',
  'conversation.notice.interrupted_unconfirmed':
    'The previous run was interrupted before finishing and won’t be re-sent automatically. You can continue below.',
  'conversation.notice.session_occupied': '{agent} is busy in another window.',
  'conversation.notice.session_archived': 'This {agent} thread is archived.',
  'conversation.notice.fork_continue_button': 'Fork & continue',
  'conversation.notice.fork_continue_pending': 'Forking…',
  'conversation.notice.fork_continue_done': 'Forked to a new thread. Ready to send.',
  'conversation.notice.continue_fresh_button': 'Continue in new thread',
  'conversation.notice.continue_fresh_pending': 'Switching…',
  'conversation.notice.continue_fresh_done': 'Switched to a new thread with prior context.',
  'conversation.notice.auth_expired':
    '{agent} sign-in expired. Sign in again to continue this session.',
  'conversation.notice.quota_limit':
    '{agent} usage limit reached. Send again once it resets to continue this session.',
  'conversation.notice.permission_blocked': '{agent} request was blocked.',
  'conversation.notice.response_too_large': '{agent} response was too large to display.',
  'conversation.notice.start_failed':
    '{agent} couldn’t start before sending. Your message wasn’t sent — try again.',
  'conversation.notice.context_carryover_pending':
    'Previous conversation history is no longer available locally. Send again to continue with prior context.',
  'conversation.notice.check_setup': 'Check setup',
  'conversation.notice.dismiss_aria': 'Dismiss notice',
  'conversation.notice.session_needs_attention': '{agent} session needs attention.',
  'conversation.issue.session_recovering.title': 'Recovering {agent}',
  'conversation.system.context_carryover': 'Continued in a fresh context',
  'conversation.system.continued_in_new_thread': 'Continued in a new thread',
  'conversation.system.worktree_exit_failed': 'Couldn’t switch back to Main: {detail}',
  'conversation.system.worktree_enter_failed': 'Couldn’t switch to the worktree: {detail}',
  'conversation.system.worktree_switch_manual_continue':
    'Worktree switch completed. Send a message to continue.',
  'conversation.work_log.unexpected_page': 'Couldn’t load the work log. Try again.',
  'conversation.work_log.changed_reopen': 'The work log updated. Open it again to view.',
  'conversation.work_log.changed_retry': 'The work log updated. Try again.',
  'conversation.history.recovery_timeout': 'Conversation recovery timed out. Try again.',
  'conversation.history.unexpected_page': 'Couldn’t load messages. Try again.',
  'conversation.history.changing_retry': 'Conversation is updating. Try again.',
  'conversation.fanout.dirty_disclosure': {
    one: '{count} workspace file changed during read-only review',
    other: '{count} workspace files changed during read-only review',
  },
  'conversation.background.strip_hint': 'Summary will post when done',
  'conversation.background.strip_hint_queued':
    'Results will arrive automatically; new messages will queue until it finishes',
  'conversation.background.strip_hint_waiting_write':
    'Waiting to start {roles}; a new message cancels the waiting {roles}',
  'conversation.background.strip_hint_waiting_write_queued':
    'Waiting to start {roles}; new messages will queue until it finishes',
  'conversation.background.stop_button': 'Stop background',
  'conversation.background.stop_tooltip_waiting_write':
    'Stop background work and cancel waiting {roles}',
  'conversation.background.stop_tooltip_running_readonly':
    'Stop background work only; running {roles} continues',
  'conversation.background.stop_tooltip_waiting_write_and_running_readonly':
    'Stop background work and cancel waiting {waitingRoles}; running {runningRoles} continues',
  'conversation.context_mode.thread_unavailable': 'Unavailable',
  'conversation.run.preparing': 'Preparing…',
  'conversation.composer.send_again': 'Send again',
  'conversation.queue.paused_background_unconfirmed':
    'Background work could not be confirmed. Resume when ready, or edit or remove this message.',
  'conversation.queue.paused_background_stopped':
    'Background task stopped. Resume when ready, or edit or remove this message.',
  'conversation.queue.paused_execution_incomplete':
    'The previous run did not complete normally. Resume when ready, or edit or remove this message.',
  'conversation.queue.paused_worktree_switch_failed':
    'Worktree switch failed. Check the workspace before resuming, or edit or remove this message.',
  'conversation.queue.paused_worktree_switch_cancelled':
    'The scheduled worktree switch was cancelled. Check the workspace before resuming, or edit or remove this message.',
  'conversation.queue.waiting_after_background':
    'Queued · sends automatically after background work finishes',
  'conversation.queue.stopping_background_to_send': 'Stopping background work…',
  'conversation.activity.background_task.completed': 'Background task completed',
  'conversation.activity.background_task.failed': 'Background task failed',
  'conversation.activity.background_task.stopped': 'Background task stopped',
  'conversation.activity.skill_loaded': 'Loaded skill · {name}',
  'conversation.skill_proposal.aria': 'Skill change proposal',
  'conversation.skill_proposal.op.create': 'Create skill',
  'conversation.skill_proposal.op.update': 'Update skill',
  'conversation.skill_proposal.op.delete': 'Delete skill',
  'conversation.skill_proposal.scope.global': 'Global',
  'conversation.skill_proposal.scope.project': 'Current project',
  'conversation.skill_proposal.status.pending': 'Waiting for confirmation',
  'conversation.skill_proposal.status.applying': 'Applying…',
  'conversation.skill_proposal.status.applied': 'Saved',
  'conversation.skill_proposal.status.applied_delete': 'Deleted',
  'conversation.skill_proposal.status.declined': 'Declined',
  'conversation.skill_proposal.status.expired': 'Expired',
  'conversation.skill_proposal.status.conflict': 'Out of date',
  'conversation.skill_proposal.status.failed': 'Failed',
  'conversation.skill_proposal.status.recovery_required': 'Needs manual check',
  'conversation.skill_proposal.view_details': 'View details',
  'conversation.skill_proposal.decline': 'Decline',
  'conversation.skill_proposal.confirm_save': 'Confirm & save',
  'conversation.skill_proposal.confirm_delete': 'Confirm delete',
  'conversation.skill_proposal.remote_only_local':
    'Skill changes can only be confirmed on the local host.',
  'conversation.skill_proposal.project_busy':
    'Wait for the active run to finish before saving to this project.',
  'conversation.skill_proposal.supporting_files_preserved':
    'Existing files under references/ and scripts/ are preserved.',
  'conversation.skill_proposal.delete_notice':
    'This removes SKILL.md and deletes the skill directory.',
  'conversation.skill_proposal.tab_diff': 'Changes',
  'conversation.skill_proposal.tab_full': 'Proposed SKILL.md',
  'conversation.skill_proposal.current_content': 'Current SKILL.md',
  'conversation.skill_proposal.loading_detail': 'Loading proposal details…',
  'conversation.skill_proposal.detail_unavailable':
    'Proposal content is no longer stored after resolution.',
  'conversation.skill_proposal.close': 'Close',
  'conversation.skill_proposal.action_failed': 'Could not update this skill proposal.',
  'conversation.error.read_timeout': 'Reading messages timed out. Try again.',
  'conversation.error.subscribe_failed': 'Could not subscribe to session updates. Try again.',
  'conversation.error.load_failed': 'Could not load conversation messages. Try again.',
  'conversation.actions.remote_not_sent_offline':
    'Not sent while the remote device is offline. Your draft is kept.',
  'conversation.actions.remote_send_uncertain':
    'Send status isn’t confirmed yet. Checking without resending.',
  'conversation.actions.dismiss_error_aria': 'Dismiss error',
  'conversation.capacity.execution':
    'All {limit} Agent operation slots are busy. Try again when an operation finishes.',
  'conversation.capacity.adapter':
    'All {limit} Agent runtime slots are busy or closing. Try again in a moment.',
  'conversation.capacity.provider':
    'Antigravity reached its concurrency limit ({limit}). Try again when a task finishes.',
  'conversation.native.context_busy':
    'A task is currently running or waiting for input in this session.',

  // ConversationTurnTimeline
  'conversation.timeline.nav_aria': 'Conversation turn timeline',
  'conversation.timeline.scroll_up_aria': 'Scroll turns up',
  'conversation.timeline.scroll_down_aria': 'Scroll turns down',
  'conversation.timeline.turn_aria': 'Turn {index} of {total}: {prompt}',
  'conversation.timeline.turn_aria_recent': 'Recent turn {index} of {total}: {prompt}',
  'conversation.timeline.counter': '{index} of {total}',
  'conversation.timeline.counter_recent': 'Latest {total} · {index} of {total}',
  'conversation.timeline.prompt_image': 'Image message',
  'conversation.timeline.prompt_terminal': 'Terminal attachment',
  'conversation.timeline.prompt_conversation': 'Referenced conversation',
  'conversation.timeline.prompt_comment': 'Comment message',
  'conversation.timeline.prompt_empty': 'Message',
  'conversation.timeline.reply_streaming': 'Generating response…',
  'conversation.timeline.reply_failed': 'Response failed',
  'conversation.timeline.reply_stopped': 'Stopped before reply',
  'conversation.timeline.reply_interrupted': 'Response interrupted',
  'conversation.timeline.reply_completed_no_text': 'Completed',
  'conversation.timeline.target_unavailable': 'This turn is no longer available.',

  // Unified multi-agent outcome presentation, 6-priority footer & 53-code catalog (M6)
  'conversation.fanout.footer.early_delivered':
    'Sent {delivered}/{total} results to Lead. {remaining} still running.',
  'conversation.fanout.footer.aggregate_done_only':
    'Some tasks have finished ({settled}/{total}). {remaining} still running.',
  'conversation.fanout.footer.aggregate_attention':
    '{settled}/{total} finished ({attention} need attention); {remaining} still running.',
  'conversation.specialist_pane.strip_title.partial': 'Partial result',
  'conversation.specialist_pane.strip_title.blocked': 'Blocked',
  'conversation.specialist_pane.strip_title.failed': 'Check failed',
  'conversation.specialist_pane.strip_title.stopped': 'Run stopped',
  'conversation.specialist_pane.strip_title.cancelled': 'Task cancelled',
  'conversation.specialist_pane.strip_title.declined': 'Request declined',
  'conversation.specialist_pane.strip_title.skipped': 'Skipped',
  'conversation.specialist_pane.diagnostic_detail': 'Diagnostic detail',
  'conversation.specialist_pane.no_findings_running':
    'Checking in progress — findings will appear here when finished…',
  'conversation.specialist_pane.no_findings_ended':
    'This run ended before producing findings. Check the reason above or the activity log.',
  'conversation.delegation.outcome_code.brief_conflict':
    'Delegation brief conflicted with repository facts.',
  'conversation.delegation.outcome_fallback.partial':
    'Finished with incomplete coverage — open details to inspect.',
  'conversation.delegation.outcome_fallback.blocked':
    'Blocked before completing — open details to inspect.',
  'conversation.delegation.decline.role_cli_unavailable':
    'The configured CLI for this role is unavailable.',
  'conversation.delegation.decline.prep_timeout': 'Preparing the specialist session timed out.',
  'conversation.delegation.decline.handoff_failed':
    'Could not hand off context to the specialist session.',
  'conversation.delegation.decline.dispatch_failed':
    'Failed to dispatch the request to the specialist.',
  'conversation.delegation.decline.user_stopped': 'Stopped by the user.',
  'conversation.delegation.decline.native_binding_rebuilt':
    'Cancelled because the native thread binding was rebuilt.',
  'conversation.delegation.decline.parent_background_stopped':
    'Stopped because the parent background task was stopped.',
  'conversation.delegation.decline.superseded_by_user_input':
    'Cancelled because you sent a new message.',
  'conversation.delegation.decline.superseded_by_plan_submission':
    'Cancelled because the plan was submitted.',
  'conversation.delegation.decline.superseded_by_plan_capture_failure':
    'Cancelled because capturing the plan failed.',
  'conversation.delegation.decline.lead_turn_not_completed':
    'Cancelled because the Lead turn ended before delegating.',
  'conversation.delegation.decline.application_restarted':
    'Interrupted because the application restarted.',
  'conversation.delegation.decline.pact_restarted': 'Interrupted because Pact restarted.',
  'conversation.delegation.decline.write_role_forbidden_in_plan':
    'Writable roles cannot run during planning.',
  'conversation.delegation.decline.git_required_for_write':
    'A Git repository is required for writable role edits.',
  'conversation.delegation.decline.worktree_unavailable':
    'The session workspace is unavailable for this role.',
  'conversation.delegation.decline.concurrent_write_conflict':
    'Blocked because another write task already holds the workspace.',
  'conversation.delegation.decline.workspace_archived':
    'Cancelled because the session was archived.',
  'conversation.delegation.decline.workspace_changes_record_failed':
    'Workspace changes could not be recorded safely.',
  'conversation.delegation.decline.background_effects_uncertain':
    'Previous background work effects could not be confirmed.',
  'conversation.delegation.decline.background_work_active':
    'Blocked from starting because active background work is still running.',
  'conversation.delegation.decline.native_recovery_required':
    'Blocked from starting until pending native recovery is resolved.',
  'conversation.delegation.decline.loop_breaker_paused':
    'Blocked from starting because repeated failures paused automatic delegation.',
  'conversation.delegation.decline.specialist_tail_unavailable':
    'Specialist output could not be retrieved after completion.',
  'conversation.delegation.decline.specialist_execution_failed':
    'Specialist execution failed before completing.',
  'conversation.delegation.decline.windows_codex_sandbox_blocked':
    'Codex sandbox is unavailable on this Windows environment.',
  'conversation.delegation.decline.execution_stopped': 'Execution was stopped before completion.',
  'conversation.delegation.decline.automatic_delivery_prep_failed':
    'Failed to prepare automatic delivery back to Lead.',
  'conversation.delegation.decline.transient_transport': 'Connection to the Agent was interrupted.',
  'conversation.delegation.decline.agent_process_crash': 'The Agent process exited unexpectedly.',
  'conversation.delegation.decline.authentication_required':
    'Agent sign-in expired or authentication is required.',
  'conversation.delegation.decline.quota_or_rate_limit': 'Agent usage limit or rate limit reached.',
  'conversation.delegation.decline.runtime_incompatible':
    'The installed Agent CLI version is incompatible.',
  'conversation.delegation.decline.native_session_occupied':
    'The native Agent session is currently busy in another window.',
  'conversation.delegation.decline.protocol_error': 'The Agent returned a protocol error.',
  'conversation.delegation.decline.response_too_large':
    'The Agent response exceeded the display size limit.',
  'conversation.delegation.decline.permission_blocked': 'The Agent request was blocked by policy.',
  'conversation.delegation.decline.unknown_delivery':
    'Delivery could not be confirmed after interruption.',
  'conversation.delegation.decline.context_limit': 'The Agent reached its context window limit.',
} as const

export type ConversationCatalog = typeof enConversationCatalog
