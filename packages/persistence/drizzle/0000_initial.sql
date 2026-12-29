CREATE TABLE `collaboration_action_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`task_id` text NOT NULL,
	`client_nonce` text NOT NULL,
	`request_digest` text NOT NULL,
	`action` text NOT NULL,
	`actor` text NOT NULL,
	`handoff_id` text NOT NULL,
	`root_receipt_id` text NOT NULL,
	`basis_json` text NOT NULL,
	`selected_finding_ids_json` text,
	`state` text NOT NULL,
	`bound_run_id` text,
	`review_state` text,
	`review_run_id` text,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `collaboration_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bound_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`review_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_nonce` ON `collaboration_action_receipts` (`session_id`,`client_nonce`);--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_handoff` ON `collaboration_action_receipts` (`handoff_id`) WHERE "collaboration_action_receipts"."active" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_run` ON `collaboration_action_receipts` (`bound_run_id`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_session_state` ON `collaboration_action_receipts` (`session_id`,`state`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_task_state` ON `collaboration_action_receipts` (`task_id`,`state`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_pending_review` ON `collaboration_action_receipts` (`task_id`,`id`) WHERE "collaboration_action_receipts"."review_state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_review_run` ON `collaboration_action_receipts` (`review_run_id`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_unsettled` ON `collaboration_action_receipts` (`id`) WHERE "collaboration_action_receipts"."bound_run_id" IS NOT NULL AND "collaboration_action_receipts"."state" IN ('bound', 'unknown');--> statement-breakpoint
CREATE TABLE `collaboration_inputs` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`task_id` text,
	`anchor_run_id` text NOT NULL,
	`input_id` text NOT NULL,
	`metadata_json` text NOT NULL,
	`digest` text NOT NULL,
	`actor` text NOT NULL,
	`policy` text NOT NULL,
	`state` text NOT NULL,
	`materialized_run_id` text,
	`created_at` text NOT NULL,
	`deadline` text NOT NULL,
	`queue_state` text DEFAULT 'queued' NOT NULL,
	`queue_reason` text,
	`queue_revision` integer DEFAULT 0 NOT NULL,
	`preview` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `collaboration_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`input_id`) REFERENCES `conversation_body_inputs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `collaboration_inputs_input_id_idx` ON `collaboration_inputs` (`input_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_inputs_pending_session` ON `collaboration_inputs` (`session_id`) WHERE "collaboration_inputs"."state" IN ('accepted','blocked');--> statement-breakpoint
CREATE INDEX `collaboration_inputs_state` ON `collaboration_inputs` (`state`,`created_at`);--> statement-breakpoint
CREATE INDEX `collaboration_inputs_session_created` ON `collaboration_inputs` (`session_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `collaboration_markdown_pages` (
	`document_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`visible_start` integer NOT NULL,
	`visible_end` integer NOT NULL,
	`tree_blob` blob NOT NULL,
	`visible_text` text NOT NULL,
	PRIMARY KEY(`document_id`, `ordinal`),
	FOREIGN KEY (`document_id`) REFERENCES `conversation_body_inputs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "collaboration_markdown_pages_blob_check" CHECK(typeof(tree_blob) = 'blob' AND length(tree_blob) BETWEEN 1 AND 40960)
);
--> statement-breakpoint
CREATE INDEX `collaboration_markdown_pages_range` ON `collaboration_markdown_pages` (`document_id`,`visible_start`,`visible_end`);--> statement-breakpoint
CREATE TABLE `collaboration_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`state_json` text NOT NULL,
	`input_sequence` integer DEFAULT 0 NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `collaboration_tasks_session_id_idx` ON `collaboration_tasks` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_tasks_active_session` ON `collaboration_tasks` (`session_id`) WHERE "collaboration_tasks"."active" = 1;--> statement-breakpoint
CREATE INDEX `collaboration_tasks_pending_workflow` ON `collaboration_tasks` (`updated_at`,`id`) WHERE "collaboration_tasks"."active" = 1 AND json_extract("collaboration_tasks"."state_json", '$.protocol') = 'native-workflow-v1' AND (json_extract("collaboration_tasks"."state_json", '$.automation') = 'active' OR (json_extract("collaboration_tasks"."state_json", '$.automation') = 'paused' AND json_extract("collaboration_tasks"."state_json", '$.pauseReason') = 'limit' AND json_extract("collaboration_tasks"."state_json", '$.kind') = 'plan' AND json_extract("collaboration_tasks"."state_json", '$.stage') IN ('plan','reply'))) AND json_extract("collaboration_tasks"."state_json", '$.status') IN ('waiting','ready');--> statement-breakpoint
CREATE TABLE `conversation_input_batch_members` (
	`batch_id` text NOT NULL,
	`member_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`comment_id` text NOT NULL,
	`comment_revision` integer NOT NULL,
	`anchor_json` text NOT NULL,
	`anchor_document_json` text,
	`body_sha256` text NOT NULL,
	`body_document_json` text,
	`state` text DEFAULT 'pending_response' NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`batch_id`, `member_id`),
	FOREIGN KEY (`batch_id`) REFERENCES `conversation_input_batches`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`comment_id`) REFERENCES `anchored_comments`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_input_batch_members_ordinal_idx` ON `conversation_input_batch_members` (`batch_id`,`ordinal`);--> statement-breakpoint
CREATE INDEX `conversation_input_batch_members_state_idx` ON `conversation_input_batch_members` (`batch_id`,`state`,`ordinal`);--> statement-breakpoint
CREATE TABLE `conversation_input_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`task_id` text,
	`sequence` integer NOT NULL,
	`client_message_id` text NOT NULL,
	`comments_revision` integer NOT NULL,
	`actor` text NOT NULL,
	`dispatch_state` text,
	`run_id` text,
	`message_id` text,
	`input_id` text,
	`member_count` integer NOT NULL,
	`body_document_json` text,
	`body_state` text DEFAULT 'pending_response' NOT NULL,
	`state` text DEFAULT 'open' NOT NULL,
	`created_at` text NOT NULL,
	`closed_at` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `collaboration_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`input_id`) REFERENCES `conversation_body_inputs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `conversation_input_batches_input_id_idx` ON `conversation_input_batches` (`input_id`);--> statement-breakpoint
CREATE INDEX `conversation_input_batches_message_id_idx` ON `conversation_input_batches` (`message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_input_batches_nonce_idx` ON `conversation_input_batches` (`session_id`,`client_message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_input_batches_task_sequence_idx` ON `conversation_input_batches` (`task_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `conversation_input_batches_task_state_sequence_idx` ON `conversation_input_batches` (`task_id`,`state`,`sequence`);--> statement-breakpoint
CREATE INDEX `conversation_input_batches_run_idx` ON `conversation_input_batches` (`run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_input_batches_preparing_session_idx` ON `conversation_input_batches` (`session_id`) WHERE "conversation_input_batches"."dispatch_state" = 'prepared';--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_input_batches_paused_session_idx` ON `conversation_input_batches` (`session_id`) WHERE "conversation_input_batches"."dispatch_state" = 'paused';--> statement-breakpoint
CREATE TABLE `conversation_queue_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`input_id` text,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`expected_revision` integer NOT NULL,
	`claim_id` text,
	`claim_expected_comments_revision` integer,
	`installed_comments_revision` integer,
	`enabled` integer,
	`target_run_id` text,
	`binding_generation` integer,
	`native_turn_id` text,
	`executor_id` text,
	`input_revision` integer,
	`result_nonce` text,
	`input_scope_json` text,
	`batch_id` text,
	`message_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`input_id`) REFERENCES `collaboration_inputs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`batch_id`) REFERENCES `conversation_input_batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `conversation_queue_operations_session_idx` ON `conversation_queue_operations` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `conversation_queue_operations_run_idx` ON `conversation_queue_operations` (`target_run_id`,`input_revision`);--> statement-breakpoint
CREATE INDEX `conversation_queue_operations_kind_state_idx` ON `conversation_queue_operations` (`kind`,`state`,`created_at`);--> statement-breakpoint
CREATE INDEX `conversation_queue_operations_input_kind_idx` ON `conversation_queue_operations` (`input_id`,`kind`,`created_at`);--> statement-breakpoint
CREATE INDEX `conversation_queue_operations_active_grant_idx` ON `conversation_queue_operations` (`target_run_id`,`input_revision`) WHERE "conversation_queue_operations"."kind" = 'steer' AND "conversation_queue_operations"."state" IN ('prepared','possibly_sent','accepted','consumed','unknown');--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_queue_operations_returned_idx` ON `conversation_queue_operations` (`session_id`) WHERE "conversation_queue_operations"."state" IN ('returned','installed');--> statement-breakpoint
CREATE TABLE `conversation_rebuild_source_refs` (
	`operation_id` text NOT NULL,
	`source_message_id` text NOT NULL,
	`source_revision` integer NOT NULL,
	`batch_id` text,
	`documents_json` text NOT NULL,
	PRIMARY KEY(`operation_id`, `source_message_id`),
	FOREIGN KEY (`operation_id`) REFERENCES `native_rebuild_operations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`batch_id`) REFERENCES `conversation_input_batches`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `conversation_rebuild_source_refs_source_message_id_idx` ON `conversation_rebuild_source_refs` (`source_message_id`);--> statement-breakpoint
CREATE TABLE `conversation_run_source_refs` (
	`run_id` text NOT NULL,
	`source_message_id` text NOT NULL,
	`source_revision` integer NOT NULL,
	`batch_id` text,
	`documents_json` text NOT NULL,
	PRIMARY KEY(`run_id`, `source_message_id`),
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`batch_id`) REFERENCES `conversation_input_batches`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `conversation_run_source_refs_source_message_id_idx` ON `conversation_run_source_refs` (`source_message_id`);--> statement-breakpoint
CREATE INDEX `conversation_run_source_refs_batch_idx` ON `conversation_run_source_refs` (`run_id`,`batch_id`);--> statement-breakpoint
CREATE TABLE `workflow_review_findings` (
	`run_id` text PRIMARY KEY NOT NULL,
	`findings_json` text NOT NULL,
	`total_count` integer NOT NULL,
	`blocking_count` integer NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`dropped_count` integer DEFAULT 0 NOT NULL,
	`settled_journal_seq` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `workflow_turns`(`run_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `workflow_turns` (
	`run_id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`stage` text NOT NULL,
	`actor` text NOT NULL,
	`input_sequence` integer NOT NULL,
	`task_revision` integer DEFAULT 0 NOT NULL,
	`authorization_json` text NOT NULL,
	`state_json` text NOT NULL,
	`plan_body_id` text,
	`plan_native_id` text,
	`verdict` text,
	`verdict_conflict` integer DEFAULT false NOT NULL,
	`reservation` text,
	`report_body_id` text,
	`applied` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `collaboration_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`plan_body_id`) REFERENCES `conversation_body_inputs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`report_body_id`) REFERENCES `conversation_body_inputs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `workflow_turns_plan_body_id_idx` ON `workflow_turns` (`plan_body_id`);--> statement-breakpoint
CREATE INDEX `workflow_turns_report_body_id_idx` ON `workflow_turns` (`report_body_id`);--> statement-breakpoint
CREATE INDEX `workflow_turns_task_created_idx` ON `workflow_turns` (`task_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `workflow_turns_task_stage_revision_idx` ON `workflow_turns` (`task_id`,`stage`,`task_revision`);--> statement-breakpoint
CREATE TABLE `agent_event_journal` (
	`session_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`run_id` text NOT NULL,
	`event_type` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `sequence`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_event_journal_run_type_sequence` ON `agent_event_journal` (`run_id`,`event_type`,`sequence`);--> statement-breakpoint
CREATE INDEX `agent_event_journal_reported_title` ON `agent_event_journal` (`session_id`) WHERE "agent_event_journal"."event_type" = 'session.title.updated' AND json_extract("agent_event_journal"."payload", '$.titleAdopted') = 1;--> statement-breakpoint
CREATE INDEX `agent_event_journal_workspace_sync_idx` ON `agent_event_journal` (`session_id`,`sequence`) WHERE "agent_event_journal"."event_type" IN ('workspace.checkpoint_restored', 'workspace.round_undone');--> statement-breakpoint
CREATE INDEX `agent_event_journal_hunk_reject_sync_idx` ON `agent_event_journal` (`session_id`,`sequence`) WHERE "agent_event_journal"."event_type" = 'workspace.hunk_rejected';--> statement-breakpoint
CREATE INDEX `agent_event_journal_worktree_fork_sync_idx` ON `agent_event_journal` (`session_id`,`sequence`) WHERE "agent_event_journal"."event_type" = 'workspace.checkpoint_worktree_forked';--> statement-breakpoint
CREATE TABLE `agent_run_activities` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`run_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`native_id` text NOT NULL,
	`kind` text NOT NULL,
	`tool_name` text,
	`title` text NOT NULL,
	`detail` text,
	`detail_bytes` integer DEFAULT 0 NOT NULL,
	`detail_chars` integer DEFAULT 0 NOT NULL,
	`detail_revision` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`segment_ordinal` integer DEFAULT 0 NOT NULL,
	`sequence` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_run_activities_run_kind_native_unique` ON `agent_run_activities` (`run_id`,`kind`,`native_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_run_activities_session_sequence_unique` ON `agent_run_activities` (`session_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `agent_run_activities_run_sequence_idx` ON `agent_run_activities` (`run_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `agent_run_activities_run_segment_sequence_idx` ON `agent_run_activities` (`run_id`,`segment_ordinal`,`sequence`);--> statement-breakpoint
CREATE INDEX `agent_run_activities_run_status_idx` ON `agent_run_activities` (`run_id`,`status`);--> statement-breakpoint
CREATE TABLE `agent_run_activity_chunks` (
	`activity_id` text NOT NULL,
	`offset` integer NOT NULL,
	`end_bytes` integer NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`activity_id`, `offset`),
	FOREIGN KEY (`activity_id`) REFERENCES `agent_run_activities`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_run_activity_chunks_offset_check" CHECK(offset >= 0 AND end_bytes > 0)
);
--> statement-breakpoint
CREATE INDEX `agent_run_activity_chunks_end_bytes_idx` ON `agent_run_activity_chunks` (`activity_id`,`end_bytes`);--> statement-breakpoint
CREATE TABLE `agent_runs` (
	`run_purpose` text DEFAULT 'ordinary' NOT NULL,
	`handoff_cursor_sequence` integer,
	`collaboration_task_id` text,
	`collaboration_kind` text,
	`collaboration_stage` text,
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`user_message_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`role_id` text DEFAULT 'lead' NOT NULL,
	`role_slug` text,
	`role_display_name` text,
	`role_capability` text,
	`role_persistence` text DEFAULT 'persistent' NOT NULL,
	`turn_write_access` text DEFAULT 'write' NOT NULL,
	`context_mode` text NOT NULL,
	`delegation_id` text,
	`resume_from_run_id` text,
	`native_thread_persisted` integer DEFAULT false NOT NULL,
	`fanout_batch_id` text,
	`status` text NOT NULL,
	`attempt_count` integer NOT NULL,
	`settings_revision` integer NOT NULL,
	`model` text,
	`permission_mode` text DEFAULT 'native' NOT NULL,
	`effort` text,
	`speed` text DEFAULT 'native' NOT NULL,
	`observed_speed` text,
	`speed_detail` text,
	`native_session_id` text,
	`native_turn_id` text,
	`native_input_ids_json` text DEFAULT '[]' NOT NULL,
	`fork_source_run_id` text,
	`binding_generation` integer DEFAULT 1 NOT NULL,
	`executor_id` text,
	`control_disposition` text DEFAULT 'retained' NOT NULL,
	`dispatch_phase` text DEFAULT 'not_sent' NOT NULL,
	`native_outcome` text,
	`native_effects_state` text DEFAULT 'unknown' NOT NULL,
	`native_effects_reason` text,
	`workspace_recording_unavailable_reason` text,
	`reexecuted_from_run_id` text,
	`reexecution_operation_id` text,
	`automatic_recovery_revoked` integer DEFAULT false NOT NULL,
	`failure_kind` text,
	`failure_message` text,
	`handoff_source_ids` text DEFAULT '[]' NOT NULL,
	`handoff_message_count` integer DEFAULT 0 NOT NULL,
	`lead_handoff_proposal_json` text,
	`lead_handoff_state` text,
	`code_trail_json` text,
	`workspace_changes_json` text,
	`progress_steps_json` text,
	`input_tokens` integer,
	`output_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`context_used_tokens` integer,
	`context_window_tokens` integer,
	`duration_ms` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`workspace_generation` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_runs_proposal_size_check" CHECK(lead_handoff_proposal_json IS NULL OR length(CAST(lead_handoff_proposal_json AS BLOB)) <= 4096),
	CONSTRAINT "agent_runs_handoff_state_check" CHECK(lead_handoff_state IS NULL OR lead_handoff_state IN ('pending','handed_off','dismissed','superseded'))
);
--> statement-breakpoint
CREATE INDEX agent_runs_code_trail_idx ON agent_runs
  (session_id, json_extract(code_trail_json, '$.trailId'))
  WHERE code_trail_json IS NOT NULL AND json_valid(code_trail_json);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_one_active_exclusive_per_session` ON `agent_runs` (`session_id`) WHERE "agent_runs"."status" IN ('starting', 'running', 'recovering') AND "agent_runs"."control_disposition" <> 'abandoned' AND ("agent_runs"."fanout_batch_id" IS NULL OR "agent_runs"."turn_write_access" <> 'read_only') AND NOT ("agent_runs"."role_id" = 'lead' AND "agent_runs"."role_persistence" = 'persistent' AND "agent_runs"."run_purpose" = 'ordinary' AND "agent_runs"."turn_write_access" = 'read_only' AND "agent_runs"."collaboration_task_id" IS NULL AND "agent_runs"."delegation_id" IS NULL) AND NOT ("agent_runs"."run_purpose" = 'delegated_specialist' AND "agent_runs"."delegation_id" IS NOT NULL AND "agent_runs"."role_id" <> 'lead' AND "agent_runs"."role_capability" IS 'read_only' AND "agent_runs"."role_persistence" = 'ephemeral_cold' AND "agent_runs"."turn_write_access" = 'read_only');--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_one_persistent_lead` ON `agent_runs` (`session_id`) WHERE "agent_runs"."status" IN ('starting','running','recovering') AND "agent_runs"."control_disposition" <> 'abandoned' AND "agent_runs"."role_id"='lead' AND "agent_runs"."role_persistence"='persistent';--> statement-breakpoint
CREATE INDEX `agent_runs_active_per_session_idx` ON `agent_runs` (`session_id`) WHERE "agent_runs"."status" IN ('starting', 'running', 'recovering') AND "agent_runs"."control_disposition" <> 'abandoned';--> statement-breakpoint
CREATE INDEX `agent_runs_fanout_batch_idx` ON `agent_runs` (`session_id`,`fanout_batch_id`) WHERE "agent_runs"."fanout_batch_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_session_created_idx` ON `agent_runs` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_session_unsettled_work_idx` ON `agent_runs` (`session_id`) WHERE ("agent_runs"."status" IN ('starting', 'running', 'recovering') AND "agent_runs"."control_disposition" <> 'abandoned') OR "agent_runs"."native_effects_state" IN ('pending', 'unknown');--> statement-breakpoint
CREATE INDEX `agent_runs_native_quit_unsettled_idx` ON `agent_runs` (`session_id`) WHERE "agent_runs"."fork_source_run_id" IS NULL AND (("agent_runs"."status" IN ('starting', 'running', 'recovering') AND "agent_runs"."control_disposition" <> 'abandoned') OR "agent_runs"."native_effects_state" IN ('pending', 'unknown') OR ("agent_runs"."dispatch_phase" IN ('possibly_sent', 'accepted', 'ended') AND "agent_runs"."native_outcome" IS NULL));--> statement-breakpoint
CREATE INDEX `agent_runs_cold_output_recovery_idx` ON `agent_runs` (`session_id`,`created_at`) WHERE "agent_runs"."role_persistence" = 'ephemeral_cold' AND "agent_runs"."fork_source_run_id" IS NULL AND "agent_runs"."control_disposition" <> 'abandoned' AND "agent_runs"."status" = 'interrupted' AND "agent_runs"."dispatch_phase" = 'ended' AND "agent_runs"."native_outcome" = 'completed';--> statement-breakpoint
CREATE INDEX `agent_runs_session_agent_native_session_idx` ON `agent_runs` (`session_id`,`agent_id`,`native_session_id`) WHERE "agent_runs"."native_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_native_generation_latest_idx` ON `agent_runs` (`session_id`,`agent_id`,`binding_generation`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_native_unacknowledged_idx` ON `agent_runs` (`session_id`,`agent_id`,`created_at`) WHERE "agent_runs"."fork_source_run_id" IS NULL AND "agent_runs"."control_disposition" <> 'abandoned' AND "agent_runs"."dispatch_phase" IN ('possibly_sent', 'accepted') AND "agent_runs"."status" IN ('failed', 'interrupted', 'recovering') AND "agent_runs"."native_outcome" IS NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_user_created_idx` ON `agent_runs` (`user_message_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `agent_runs_user_artifacts_idx` ON `agent_runs` (`user_message_id`,`agent_id`,`created_at`,`id`) WHERE "agent_runs"."workspace_changes_json" IS NOT NULL OR "agent_runs"."control_disposition" = 'abandoned';--> statement-breakpoint
CREATE INDEX `agent_runs_session_pending_handoff_idx` ON `agent_runs` (`session_id`) WHERE "agent_runs"."lead_handoff_state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_reexecution_operation_idx` ON `agent_runs` (`reexecution_operation_id`) WHERE "agent_runs"."reexecution_operation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_session_agent_accepted_idx` ON `agent_runs` (`session_id`,`agent_id`,`created_at`) WHERE "agent_runs"."native_turn_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_user_agent_accepted_idx` ON `agent_runs` (`user_message_id`,`agent_id`) WHERE "agent_runs"."native_turn_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_native_role_latest_idx` ON `agent_runs` (`session_id`,`role_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_native_role_generation_latest_idx` ON `agent_runs` (`session_id`,`role_id`,`binding_generation`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_native_role_unacknowledged_idx` ON `agent_runs` (`session_id`,`role_id`,`created_at`) WHERE "agent_runs"."fork_source_run_id" IS NULL AND "agent_runs"."control_disposition" <> 'abandoned' AND "agent_runs"."dispatch_phase" IN ('possibly_sent', 'accepted') AND "agent_runs"."status" IN ('failed', 'interrupted', 'recovering') AND "agent_runs"."native_outcome" IS NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_user_role_artifacts_idx` ON `agent_runs` (`user_message_id`,`role_id`,`created_at`,`id`) WHERE "agent_runs"."workspace_changes_json" IS NOT NULL OR "agent_runs"."control_disposition" = 'abandoned';--> statement-breakpoint
CREATE INDEX `agent_runs_delegation_idx` ON `agent_runs` (`delegation_id`) WHERE "agent_runs"."delegation_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `anchored_comments` (
	`pending_receipt_id` text,
	`draft_revision` integer DEFAULT 1 NOT NULL,
	`answer_key` text,
	`return_operation_id` text,
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`body` text NOT NULL,
	`anchor_json` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`sent_with_message_id` text,
	`position` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sent_with_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `anchored_comments_session_position_unique` ON `anchored_comments` (`session_id`,`position`);--> statement-breakpoint
CREATE INDEX `anchored_comments_sent_message_position_idx` ON `anchored_comments` (`sent_with_message_id`,`position`);--> statement-breakpoint
CREATE INDEX anchored_comments_code_trail_idx ON anchored_comments
  (session_id, json_extract(anchor_json, '$.trail.trailId'), position)
  WHERE sent_with_message_id IS NOT NULL AND json_extract(anchor_json, '$.trail.trailId') IS NOT NULL;--> statement-breakpoint
CREATE INDEX `anchored_comments_message_source_idx` ON `anchored_comments` (`session_id`, json_extract(`anchor_json`, '$.messageId')) WHERE json_extract(`anchor_json`, '$.type') = 'message';--> statement-breakpoint
CREATE INDEX `anchored_comments_session_draft_position_idx` ON `anchored_comments` (`session_id`,`position`) WHERE "anchored_comments"."sent_with_message_id" IS NULL;--> statement-breakpoint
CREATE INDEX `anchored_comments_active_return_owner_idx` ON `anchored_comments` (`session_id`,`return_operation_id`) WHERE "anchored_comments"."sent_with_message_id" IS NULL AND "anchored_comments"."pending_receipt_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `anchored_comments_unsent_answer_unique` ON `anchored_comments` (`session_id`,`answer_key`) WHERE "anchored_comments"."sent_with_message_id" IS NULL AND "anchored_comments"."pending_receipt_id" IS NULL AND "anchored_comments"."answer_key" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `comment_draft_receipts` (
	`request_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`comment_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`comments_revision` integer NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `comment_draft_receipts_session_idx` ON `comment_draft_receipts` (`session_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `conversation_body_inputs` (
	`projection_basis` text,
	`projection_pages` integer,
	`source_run_id` text,
	`pending_receipt_id` text,
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`client_message_id` text NOT NULL,
	`owner_key` text NOT NULL,
	`purpose` text NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`chars` integer DEFAULT 0 NOT NULL,
	`parts` integer DEFAULT 0 NOT NULL,
	`sealed` integer DEFAULT false NOT NULL,
	`hash` text,
	`committed_message_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`source_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`committed_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `conversation_body_inputs_session_id_idx` ON `conversation_body_inputs` (`session_id`);--> statement-breakpoint
CREATE INDEX `conversation_body_inputs_source_run_id_idx` ON `conversation_body_inputs` (`source_run_id`);--> statement-breakpoint
CREATE INDEX `conversation_body_inputs_committed_message_id_idx` ON `conversation_body_inputs` (`committed_message_id`);--> statement-breakpoint
CREATE INDEX `conversation_body_inputs_committed_answer_idx` ON `conversation_body_inputs` (`committed_message_id`) WHERE "conversation_body_inputs"."committed_message_id" IS NOT NULL AND "conversation_body_inputs"."purpose"='answer';--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_body_inputs_owner_nonce_idx` ON `conversation_body_inputs` (`owner_key`,`session_id`,`client_message_id`,`purpose`) WHERE "conversation_body_inputs"."committed_message_id" IS NULL;--> statement-breakpoint
CREATE INDEX `conversation_body_inputs_owner_capacity_idx` ON `conversation_body_inputs` (`owner_key`,`bytes`,`parts`) WHERE "conversation_body_inputs"."committed_message_id" IS NULL AND "conversation_body_inputs"."pending_receipt_id" IS NULL AND "conversation_body_inputs"."source_run_id" IS NULL AND "conversation_body_inputs"."purpose" <> 'cutoff';--> statement-breakpoint
CREATE INDEX `conversation_body_inputs_bytes_idx` ON `conversation_body_inputs` (`bytes`,`parts`) WHERE "conversation_body_inputs"."committed_message_id" IS NULL AND "conversation_body_inputs"."pending_receipt_id" IS NULL AND "conversation_body_inputs"."source_run_id" IS NULL AND "conversation_body_inputs"."purpose" <> 'cutoff';--> statement-breakpoint
CREATE INDEX `conversation_body_inputs_unreferenced_expiry_idx` ON `conversation_body_inputs` (`updated_at`) WHERE "conversation_body_inputs"."committed_message_id" IS NULL AND "conversation_body_inputs"."pending_receipt_id" IS NULL AND "conversation_body_inputs"."source_run_id" IS NULL AND "conversation_body_inputs"."purpose" <> 'cutoff';--> statement-breakpoint
CREATE TABLE `conversation_body_parts` (
	`input_id` text NOT NULL,
	`offset` integer NOT NULL,
	`text` text NOT NULL,
	`end_bytes` integer NOT NULL,
	PRIMARY KEY(`input_id`, `offset`),
	FOREIGN KEY (`input_id`) REFERENCES `conversation_body_inputs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `conversation_body_parts_input_end_bytes_idx` ON `conversation_body_parts` (`input_id`,`end_bytes`);--> statement-breakpoint
CREATE TABLE `conversation_cutoff_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`source_session_id` text NOT NULL,
	`message_id` text,
	`preserved_message_id` text NOT NULL,
	`message_sequence` integer NOT NULL,
	`role` text NOT NULL,
	`agent_id` text,
	`message_created_at` text NOT NULL,
	`valid_up_to_mutation_seq` integer NOT NULL,
	`state` text NOT NULL,
	`is_visible` integer NOT NULL,
	`content_inline` text,
	`body_input_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`body_input_id`) REFERENCES `conversation_body_inputs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "conversation_cutoff_revisions_body_check" CHECK((content_inline IS NOT NULL AND body_input_id IS NULL) OR (content_inline IS NULL AND body_input_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX `conversation_cutoff_revisions_message_id_idx` ON `conversation_cutoff_revisions` (`message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_cutoff_revisions_msg_seq_unique_idx` ON `conversation_cutoff_revisions` (`preserved_message_id`,`valid_up_to_mutation_seq`);--> statement-breakpoint
CREATE INDEX `conversation_cutoff_revisions_source_msg_idx` ON `conversation_cutoff_revisions` (`source_session_id`,`preserved_message_id`,`valid_up_to_mutation_seq`);--> statement-breakpoint
CREATE INDEX `conversation_cutoff_revisions_source_seq_idx` ON `conversation_cutoff_revisions` (`source_session_id`,`message_sequence`,`valid_up_to_mutation_seq`);--> statement-breakpoint
CREATE INDEX `conversation_cutoff_revisions_body_input_idx` ON `conversation_cutoff_revisions` (`body_input_id`);--> statement-breakpoint
CREATE TABLE `conversation_cutoffs` (
	`id` text PRIMARY KEY NOT NULL,
	`source_session_id` text NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_operation_id` text NOT NULL,
	`max_message_sequence` integer NOT NULL,
	`session_mutation_seq` integer NOT NULL,
	`streaming_message_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "conversation_cutoffs_bounds_check" CHECK(max_message_sequence >= -1 AND session_mutation_seq >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_cutoffs_owner_unique_idx` ON `conversation_cutoffs` (`owner_kind`,`owner_operation_id`);--> statement-breakpoint
CREATE INDEX `conversation_cutoffs_source_seq_idx` ON `conversation_cutoffs` (`source_session_id`,`session_mutation_seq`);--> statement-breakpoint
CREATE INDEX `conversation_cutoffs_source_max_msg_idx` ON `conversation_cutoffs` (`source_session_id`,`max_message_sequence`,`session_mutation_seq`);--> statement-breakpoint
CREATE TABLE `conversation_message_chunks` (
	`message_id` text NOT NULL,
	`offset` integer NOT NULL,
	`end_bytes` integer NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`message_id`, `offset`),
	FOREIGN KEY (`message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "conversation_message_chunks_offset_check" CHECK(offset >= 0 AND end_bytes > 0)
);
--> statement-breakpoint
CREATE INDEX `conversation_message_chunks_end_bytes_idx` ON `conversation_message_chunks` (`message_id`,`end_bytes`);--> statement-breakpoint
CREATE TABLE `conversation_message_images` (
	`message_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`image_id` text NOT NULL,
	PRIMARY KEY(`message_id`, `ordinal`),
	FOREIGN KEY (`message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`image_id`) REFERENCES `conversation_image_assets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_message_images_unique_idx` ON `conversation_message_images` (`message_id`,`image_id`);--> statement-breakpoint
CREATE INDEX `conversation_message_images_asset_idx` ON `conversation_message_images` (`image_id`);--> statement-breakpoint
CREATE TABLE `conversation_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`run_id` text,
	`reply_to_message_id` text,
	`is_visible` integer DEFAULT true NOT NULL,
	`role` text NOT NULL,
	`agent_id` text,
	`role_id` text,
	`role_slug` text,
	`role_display_name` text,
	`role_capability` text,
	`role_persistence` text,
	`context_mode` text,
	`delegation_id` text,
	`fanout_batch_id` text,
	`route_kind` text,
	`route_agents_json` text,
	`skill_invocation_json` text,
	`route_pending_agent_id` text,
	`source_message_id` text,
	`origin_side_chat_json` text,
	`origin_cross_session_json` text,
	`workspace_restore_json` text,
	`terminal_attachments_json` text,
	`conversation_attachments_json` text,
	`content` text NOT NULL,
	`content_bytes` integer DEFAULT 0 NOT NULL,
	`content_chars` integer DEFAULT 0 NOT NULL,
	`final_segment_offset` integer,
	`content_revision` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`sequence` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_messages_session_sequence_unique` ON `conversation_messages` (`session_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `conversation_messages_session_role_state_sequence_idx` ON `conversation_messages` (`session_id`,`role`,`state`,`sequence`);--> statement-breakpoint
CREATE INDEX `conversation_messages_run_role_idx` ON `conversation_messages` (`run_id`,`role`,`sequence`,`is_visible`);--> statement-breakpoint
CREATE INDEX `conversation_messages_native_complete_idx` ON `conversation_messages` (`run_id`,`id`) WHERE "conversation_messages"."role" = 'assistant' AND "conversation_messages"."is_visible" = 1 AND "conversation_messages"."state" = 'complete' AND length("conversation_messages"."content") > 0;--> statement-breakpoint
CREATE INDEX `conversation_messages_session_visible_sequence_idx` ON `conversation_messages` (`session_id`,`is_visible`,`sequence`);--> statement-breakpoint
CREATE INDEX `conversation_messages_archived_background_idx` ON `conversation_messages` (`session_id`,`sequence`) WHERE "conversation_messages"."is_visible" = 0 AND "conversation_messages"."role" = 'assistant' AND "conversation_messages"."run_id" IS NULL AND "conversation_messages"."source_message_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_messages_visible_segment_reply_unique` ON `conversation_messages` (`run_id`,`reply_to_message_id`) WHERE "conversation_messages"."role" = 'assistant' AND "conversation_messages"."is_visible" = 1 AND "conversation_messages"."run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `conversation_messages_session_role_idx` ON `conversation_messages` (`session_id`,`role_id`,`sequence`) WHERE "conversation_messages"."role_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `conversation_messages_pending_route_idx` ON `conversation_messages` (`route_pending_agent_id`,`session_id`) WHERE "conversation_messages"."route_pending_agent_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `conversation_output_snapshots` (
	`session_id` text NOT NULL,
	`run_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`after_message_id` text NOT NULL,
	`source_message_id` text,
	`source_sequence` integer,
	`after_sequence` integer DEFAULT 0 NOT NULL,
	`has_body` integer DEFAULT false NOT NULL,
	`frozen` integer DEFAULT false NOT NULL,
	`prefix_chars` integer DEFAULT 0 NOT NULL,
	`seam_chars` integer DEFAULT 0 NOT NULL,
	`frozen_at` text,
	`context_sequence` integer NOT NULL,
	`context_rank` integer NOT NULL,
	PRIMARY KEY(`run_id`, `ordinal`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`after_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `conversation_output_snapshots_after_message_id_idx` ON `conversation_output_snapshots` (`after_message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_output_snapshots_source_unique` ON `conversation_output_snapshots` (`source_message_id`);--> statement-breakpoint
CREATE INDEX `conversation_output_snapshots_session_idx` ON `conversation_output_snapshots` (`session_id`,`run_id`);--> statement-breakpoint
CREATE INDEX `conversation_output_snapshots_source_order_idx` ON `conversation_output_snapshots` (`session_id`,`source_sequence`,`source_message_id`);--> statement-breakpoint
CREATE INDEX `conversation_output_snapshots_input_order_idx` ON `conversation_output_snapshots` (`session_id`,`after_sequence`,`run_id`);--> statement-breakpoint
CREATE INDEX `conversation_output_snapshots_context_order_idx` ON `conversation_output_snapshots` (`session_id`,`context_sequence`,`run_id`) WHERE "conversation_output_snapshots"."ordinal"=0;--> statement-breakpoint
CREATE TABLE `delegation_role_snapshots` (
	`session_id` text NOT NULL,
	`role_id` text NOT NULL,
	`revision` integer NOT NULL,
	`role_json` text NOT NULL,
	PRIMARY KEY(`session_id`, `role_id`, `revision`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `incremental_triages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`batch_id` text NOT NULL,
	`origin_run_id` text NOT NULL,
	`intent_revision` integer NOT NULL,
	`settings_revision` integer NOT NULL,
	`started_ms` integer NOT NULL,
	`attempt` integer NOT NULL,
	`observed_json` text NOT NULL,
	`phase` text NOT NULL,
	`decision_json` text,
	`lead_run_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`origin_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "triage_attempt_cap" CHECK(attempt IN (1,2))
);
--> statement-breakpoint
CREATE INDEX `incremental_triages_origin_run_id_idx` ON `incremental_triages` (`origin_run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `triage_session_active` ON `incremental_triages` (`session_id`) WHERE "incremental_triages"."phase"='analyzing';--> statement-breakpoint
CREATE UNIQUE INDEX `triage_batch_attempt` ON `incremental_triages` (`session_id`,`batch_id`,`attempt`);--> statement-breakpoint
CREATE INDEX `triage_pending_escalations` ON `incremental_triages` (`session_id`,`started_ms`) WHERE "incremental_triages"."phase"='escalated' AND "incremental_triages"."lead_run_id" IS NULL;--> statement-breakpoint
CREATE TABLE `native_agent_contexts` (
	`session_id` text NOT NULL,
	`role_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`native_session_id` text,
	`binding_generation` integer DEFAULT 1 NOT NULL,
	`executor_id` text,
	`continuation_state` text DEFAULT 'recovery_required' NOT NULL,
	`recovery_reason` text,
	`recovery_action` text,
	`permission_requests_json` text,
	`state` text NOT NULL,
	`last_run_id` text,
	`recovery_failure_kind` text,
	`recovery_failure_message` text,
	`rebuild_message_count` integer,
	`rebuilt_through_sequence` integer,
	`fork_through_sequence` integer,
	`occupied_from_generation` integer,
	`delivered_cutoff_ids_json` text,
	`delivered_instructions_sha256` text,
	`workspace_sync_journal_seq` integer DEFAULT -1 NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `role_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `native_contexts_pending_permission_idx` ON `native_agent_contexts` (`session_id`,`role_id`) WHERE "native_agent_contexts"."permission_requests_json" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `native_contexts_quit_unsettled_idx` ON `native_agent_contexts` (`session_id`) WHERE "native_agent_contexts"."continuation_state" IN ('responding', 'waiting_user');--> statement-breakpoint
CREATE INDEX `native_contexts_recovery_idx` ON `native_agent_contexts` (`session_id`) WHERE "native_agent_contexts"."continuation_state" IN ('responding','waiting_user','checking','rebuilding');--> statement-breakpoint
CREATE INDEX `native_contexts_session_agent_idx` ON `native_agent_contexts` (`session_id`,`agent_id`);--> statement-breakpoint
CREATE TABLE `native_fork_candidate_receipts` (
	`operation_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`native_session_id` text NOT NULL,
	`witness_json` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`operation_id`, `agent_id`, `native_session_id`),
	FOREIGN KEY (`operation_id`) REFERENCES `session_fork_operations`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE TABLE `native_fork_intents` (
	`operation_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`source_json` text NOT NULL,
	`state` text NOT NULL,
	`dispatched` integer DEFAULT false NOT NULL,
	`candidate_missing` integer DEFAULT false NOT NULL,
	`candidate_verified` integer DEFAULT false NOT NULL,
	`phase` text DEFAULT 'fork' NOT NULL,
	`settings_revision` integer DEFAULT 1 NOT NULL,
	`native_session_id` text,
	`witness_json` text,
	`executor_id` text,
	`native_work_state` text DEFAULT 'not_dispatched' NOT NULL,
	`reason` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`operation_id`, `agent_id`),
	FOREIGN KEY (`operation_id`) REFERENCES `session_fork_operations`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `native_fork_intents_work_idx` ON `native_fork_intents` (`native_work_state`,`operation_id`);--> statement-breakpoint
CREATE INDEX `native_fork_intents_recovery_idx` ON `native_fork_intents` (`operation_id`) WHERE "native_fork_intents"."native_work_state" = 'pending' OR "native_fork_intents"."state" IN ('forking','initializing') OR ("native_fork_intents"."state" = 'prepared' AND "native_fork_intents"."dispatched" = 0);--> statement-breakpoint
CREATE TABLE `native_rebuild_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`role_id` text DEFAULT 'lead' NOT NULL,
	`agent_id` text NOT NULL,
	`old_generation` integer NOT NULL,
	`old_native_session_id` text,
	`old_run_id` text,
	`abandon` integer NOT NULL,
	`stage` text NOT NULL,
	`provisional_native_session_id` text,
	`source_hash` text,
	`source_chunks_json` text,
	`initialization_witness_json` text,
	`returned_input_json` text,
	`message_count` integer DEFAULT 0 NOT NULL,
	`through_sequence` integer DEFAULT -1 NOT NULL,
	`failure_reason` text,
	`check_action` text DEFAULT 'inspect' NOT NULL,
	`native_work_state` text DEFAULT 'not_dispatched' NOT NULL,
	`creation_executor_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`old_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `native_rebuild_operations_old_run_id_idx` ON `native_rebuild_operations` (`old_run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `native_rebuild_operations_returned_input_idx` ON `native_rebuild_operations` (`session_id`) WHERE json_extract("native_rebuild_operations"."returned_input_json", '$.state') IN ('pending', 'installed');--> statement-breakpoint
CREATE INDEX `native_rebuild_operations_unsettled_work_idx` ON `native_rebuild_operations` (`session_id`) WHERE "native_rebuild_operations"."native_work_state" IN ('pending', 'unknown');--> statement-breakpoint
CREATE INDEX `native_rebuild_operations_binding_idx` ON `native_rebuild_operations` (`session_id`,`role_id`,`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `native_rebuild_operations_one_pending_idx` ON `native_rebuild_operations` (`session_id`,`role_id`) WHERE "native_rebuild_operations"."stage" IN ('preparing', 'creating', 'seeding', 'unconfirmed');--> statement-breakpoint
CREATE TABLE `pact_skill_change_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`run_id` text NOT NULL,
	`native_call_id` text NOT NULL,
	`operation` text NOT NULL,
	`scope` text NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`workspace_identity` text,
	`workspace_generation` integer,
	`expected_hash` text,
	`proposed_hash` text,
	`proposed_content` text,
	`request_hash` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`failure_reason` text,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`resolved_at` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "pact_skill_proposals_operation_check" CHECK(operation IN ('create', 'update', 'delete')),
	CONSTRAINT "pact_skill_proposals_scope_check" CHECK(scope IN ('global', 'project')),
	CONSTRAINT "pact_skill_proposals_status_check" CHECK(status IN ('pending', 'applying', 'applied', 'declined', 'expired', 'conflict', 'failed', 'recovery_required')),
	CONSTRAINT "pact_skill_proposals_project_check" CHECK((scope = 'project' AND project_id IS NOT NULL) OR (scope = 'global' AND project_id IS NULL)),
	CONSTRAINT "pact_skill_proposals_terminal_content_check" CHECK(status IN ('pending', 'applying') OR proposed_content IS NULL),
	CONSTRAINT "pact_skill_proposals_content_check" CHECK(proposed_content IS NULL OR octet_length(proposed_content) <= 32768)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pact_skill_proposals_call_unique` ON `pact_skill_change_proposals` (`run_id`,`native_call_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `pact_skill_proposals_active_target_unique` ON `pact_skill_change_proposals` (`scope`,coalesce(project_id, ''),lower(name)) WHERE status IN ('pending', 'applying');--> statement-breakpoint
CREATE INDEX `pact_skill_proposals_session_idx` ON `pact_skill_change_proposals` (`session_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `pact_skill_proposals_expiry_idx` ON `pact_skill_change_proposals` (`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `result_deliveries` (
	`session_id` text NOT NULL,
	`task_id` text NOT NULL,
	`origin_run_id` text NOT NULL,
	`intent_revision` integer NOT NULL,
	`result_revision` integer NOT NULL,
	`triaged_revision` integer DEFAULT 0 NOT NULL,
	`lead_delivery_state` text DEFAULT 'pending' NOT NULL,
	`delivery_run_id` text,
	`delivery_intent_revision` integer,
	`revoked_at` text,
	PRIMARY KEY(`task_id`, `result_revision`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `role_delegations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "delivery_revisions" CHECK(intent_revision >= 0 AND result_revision >= 1 AND triaged_revision BETWEEN 0 AND result_revision),
	CONSTRAINT "delivery_owner" CHECK((lead_delivery_state IN ('pending','superseded') AND delivery_run_id IS NULL AND delivery_intent_revision IS NULL) OR (lead_delivery_state IN ('claimed','accepted','unknown') AND delivery_run_id IS NOT NULL AND delivery_intent_revision IS NOT NULL AND delivery_intent_revision >= 0))
);
--> statement-breakpoint
CREATE INDEX `result_deliveries_session_id_idx` ON `result_deliveries` (`session_id`);--> statement-breakpoint
CREATE INDEX `result_deliveries_consumer_idx` ON `result_deliveries` (`delivery_run_id`) WHERE "result_deliveries"."delivery_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `result_deliveries_pending_idx` ON `result_deliveries` (`session_id`,`origin_run_id`,`task_id`) WHERE "result_deliveries"."lead_delivery_state"='pending';--> statement-breakpoint
CREATE TABLE `role_delegations` (
	`intent_revision` integer DEFAULT 0 NOT NULL,
	`delivery_mode` text DEFAULT 'with_batch' NOT NULL,
	`waiting_for_write_lease` integer DEFAULT false NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`root_user_message_id` text NOT NULL,
	`parent_run_id` text NOT NULL,
	`fanout_batch_id` text,
	`native_call_id` text NOT NULL,
	`turn_sequence_ordinal` integer NOT NULL,
	`target_role_id` text NOT NULL,
	`target_role_slug` text NOT NULL,
	`target_role_display_name` text NOT NULL,
	`target_role_revision` integer NOT NULL,
	`target_agent_id` text NOT NULL,
	`capability` text NOT NULL,
	`turn_write_access` text NOT NULL,
	`role_persistence` text NOT NULL,
	`context_mode` text NOT NULL,
	`resume_from_delegation_id` text,
	`resume_from_run_id` text,
	`goal` text NOT NULL,
	`done_criteria` text NOT NULL,
	`brief` text,
	`context_refs_json` text DEFAULT '[]' NOT NULL,
	`suggested_paths_json` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`outcome_kind` text,
	`outcome_code` text,
	`outcome_reason` text,
	`repo_modified_paths_json` text,
	`approval_prompt_json` text,
	`specialist_run_id` text,
	`resume_lead_run_id` text,
	`resume_claimed_at` text,
	`resume_failure_reason` text,
	`resume_failed_at` text,
	`result_summary` text,
	`decline_code` text,
	`decline_reason` text,
	`clarification_json` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`specialist_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resume_lead_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "role_delegations_agent_check" CHECK(target_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "role_delegations_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "role_delegations_write_access_check" CHECK(turn_write_access IN ('read_only', 'write')),
	CONSTRAINT "role_delegations_persistence_check" CHECK(role_persistence IN ('persistent', 'ephemeral_cold')),
	CONSTRAINT "role_delegations_status_check" CHECK(status IN ('queued_on_turn', 'awaiting_approval', 'approved', 'running', 'completed', 'declined', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE INDEX `role_delegations_unclaimed_idx` ON `role_delegations` (`session_id`,`created_at`,`id`) WHERE resume_claimed_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `role_delegations_parent_call_unique` ON `role_delegations` (`parent_run_id`,`native_call_id`);--> statement-breakpoint
CREATE INDEX `role_delegations_resume_ordinal_idx` ON `role_delegations` (`resume_lead_run_id`,`turn_sequence_ordinal`) WHERE "role_delegations"."resume_lead_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `role_delegations_active_role_revision_idx` ON `role_delegations` (`session_id`,`target_role_id`,`target_role_revision`) WHERE "role_delegations"."status" IN ('queued_on_turn','approved','awaiting_approval','running');--> statement-breakpoint
CREATE INDEX `role_delegations_executable_idx` ON `role_delegations` (`created_at`,`id`) WHERE ("role_delegations"."status" IN ('queued_on_turn','approved','running') OR ("role_delegations"."status" IN ('completed','declined','failed') AND "role_delegations"."resume_claimed_at" IS NULL));--> statement-breakpoint
CREATE INDEX `role_delegations_session_status_created_idx` ON `role_delegations` (`session_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `role_delegations_session_root_ordinal_idx` ON `role_delegations` (`session_id`,`root_user_message_id`,`turn_sequence_ordinal`);--> statement-breakpoint
CREATE INDEX `role_delegations_session_parent_ordinal_idx` ON `role_delegations` (`session_id`,`parent_run_id`,`turn_sequence_ordinal`);--> statement-breakpoint
CREATE INDEX `role_delegations_session_prestart_terminal_idx` ON `role_delegations` (`session_id`,`updated_at`,`id`) WHERE "role_delegations"."specialist_run_id" IS NULL AND "role_delegations"."status" IN ('failed', 'declined', 'cancelled');--> statement-breakpoint
CREATE INDEX `role_delegations_specialist_run_idx` ON `role_delegations` (`specialist_run_id`) WHERE "role_delegations"."specialist_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `role_delegations_fanout_batch_idx` ON `role_delegations` (`session_id`,`fanout_batch_id`) WHERE "role_delegations"."fanout_batch_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `role_delegations_session_resume_failed_idx` ON `role_delegations` (`session_id`,`updated_at`,`id`) WHERE "role_delegations"."resume_failed_at" IS NOT NULL AND "role_delegations"."resume_lead_run_id" IS NULL;--> statement-breakpoint
CREATE INDEX `role_delegations_session_settled_summary_idx` ON `role_delegations` (`session_id`,`updated_at`,`id`) WHERE "role_delegations"."resume_claimed_at" IS NOT NULL AND "role_delegations"."resume_failed_at" IS NULL AND (("role_delegations"."status" IN ('completed', 'failed', 'declined') AND (("role_delegations"."fanout_batch_id" IS NOT NULL AND "role_delegations"."clarification_json" IS NOT NULL) OR "role_delegations"."outcome_kind" IS NOT NULL OR "role_delegations"."repo_modified_paths_json" IS NOT NULL)) OR ("role_delegations"."status" = 'cancelled' AND ("role_delegations"."repo_modified_paths_json" IS NOT NULL OR "role_delegations"."decline_code" = 'lead_cancelled')));--> statement-breakpoint
CREATE TABLE `session_control_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`source_session_id` text NOT NULL,
	`source_run_id` text,
	`source_message_id` text,
	`native_call_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`target_project_id` text NOT NULL,
	`target_session_id` text,
	`target_session_title` text NOT NULL,
	`cross_project` integer DEFAULT false NOT NULL,
	`summary_json` text NOT NULL,
	`hop_depth` integer DEFAULT 0 NOT NULL,
	`delivered_message_id` text,
	`reply_to_caller` integer DEFAULT false NOT NULL,
	`reply_delivered_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "session_control_actions_kind_check" CHECK(kind IN ('create_session', 'send_session_message', 'organize_session', 'enter_worktree', 'exit_worktree')),
	CONSTRAINT "session_control_actions_status_check" CHECK(status IN ('completed', 'queued_paused', 'failed')),
	CONSTRAINT "session_control_actions_summary_bytes_check" CHECK(length(CAST(summary_json AS BLOB)) <= 16384),
	CONSTRAINT "session_control_actions_hop_depth_check" CHECK(hop_depth >= 0 AND hop_depth <= 2)
);
--> statement-breakpoint
CREATE INDEX `session_control_actions_source_message_id_idx` ON `session_control_actions` (`source_message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_control_actions_run_call_unique` ON `session_control_actions` (`source_run_id`,`native_call_id`) WHERE "session_control_actions"."source_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `session_control_actions_source_target_created_idx` ON `session_control_actions` (`source_session_id`,`target_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_control_actions_source_session_created_idx` ON `session_control_actions` (`source_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_control_actions_target_source_created_idx` ON `session_control_actions` (`target_session_id`,`source_session_id`,`created_at`) WHERE "session_control_actions"."target_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `session_control_actions_pending_reply_idx` ON `session_control_actions` (`target_session_id`,`reply_to_caller`) WHERE "session_control_actions"."reply_to_caller" = 1 AND "session_control_actions"."reply_delivered_at" IS NULL AND "session_control_actions"."target_session_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `session_fork_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`source_session_id` text NOT NULL,
	`source_message_id` text NOT NULL,
	`source_sequence` integer NOT NULL,
	`source_revision` text NOT NULL,
	`settings_revision` integer NOT NULL,
	`full_consent_json` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`ready` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`workspace_mode` text DEFAULT 'main' NOT NULL,
	`source_workspace_root` text,
	`target_workspace_root` text,
	`workspace_generation` integer DEFAULT 0 NOT NULL,
	`checkpoint_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "session_forks_workspace_check" CHECK(
  (workspace_mode = 'main' AND source_workspace_root IS NULL AND target_workspace_root IS NULL AND checkpoint_id IS NULL)
  OR (workspace_mode = 'worktree' AND source_workspace_root IS NOT NULL AND target_workspace_root IS NOT NULL AND checkpoint_id IS NOT NULL)
)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_fork_operations_session_id_unique` ON `session_fork_operations` (`session_id`);--> statement-breakpoint
CREATE INDEX `session_forks_source_pending_idx` ON `session_fork_operations` (`source_session_id`,`ready`);--> statement-breakpoint
CREATE TABLE `workspace_review_evidence` (
	`run_id` text PRIMARY KEY NOT NULL,
	`checkout_id` text NOT NULL,
	`baseline` text,
	`completion` text,
	`delivery` text,
	`formal` integer DEFAULT false NOT NULL,
	`verified` integer DEFAULT false NOT NULL,
	`partial_paths` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_partial_writes` ON `workspace_review_evidence` (`checkout_id`,`updated_at`) WHERE "workspace_review_evidence"."partial_paths" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `workspace_write_leases` (
	`token` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`checkout_id` text NOT NULL,
	`canonical_root` text NOT NULL,
	`git_common_dir` text,
	`run_id` text,
	`effect_run_id` text,
	`prior_run_id` text,
	`recording` integer NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_write_leases_run_id_unique` ON `workspace_write_leases` (`run_id`);--> statement-breakpoint
CREATE INDEX `workspace_write_leases_session_idx` ON `workspace_write_leases` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_write_leases_session_id_unique` ON `workspace_write_leases` (`session_id`) WHERE "workspace_write_leases"."prior_run_id" IS NULL;--> statement-breakpoint
CREATE TABLE `worktree_promotion_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`trigger_run_id` text NOT NULL,
	`expected_workspace_generation` integer NOT NULL,
	`operation_kind` text DEFAULT 'enter' NOT NULL,
	`source_worktree_id` text,
	`exit_action` text,
	`discard_changes` integer DEFAULT false NOT NULL,
	`branch_slug` text,
	`resolved_branch_name` text,
	`base_ref` text,
	`requested_dirty_mode` text,
	`dirty_mode` text,
	`expected_main_head_oid` text,
	`inspection_fingerprint` text,
	`summary` text,
	`native_call_id` text NOT NULL,
	`status` text NOT NULL,
	`continuation_run_id` text,
	`failure_message` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`trigger_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "worktree_promotions_kind_check" CHECK(operation_kind IN ('enter','exit')),
	CONSTRAINT "worktree_promotions_target_check" CHECK((operation_kind = 'enter' AND branch_slug IS NOT NULL AND requested_dirty_mode IS NOT NULL AND requested_dirty_mode IN ('auto','clean','copy') AND dirty_mode IS NOT NULL AND dirty_mode IN ('clean','copy') AND source_worktree_id IS NULL AND exit_action IS NULL AND discard_changes = 0) OR (operation_kind = 'exit' AND source_worktree_id IS NOT NULL AND exit_action IS NOT NULL AND exit_action IN ('keep','remove') AND (discard_changes = 0 OR (exit_action = 'remove' AND discard_changes = 1)))),
	CONSTRAINT "worktree_promotions_status_check" CHECK(status IN ('pending_cutover','promoting','promoted','continued','cancelled','failed'))
);
--> statement-breakpoint
CREATE INDEX `worktree_promotions_session_status_idx` ON `worktree_promotion_operations` (`session_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `worktree_promotions_trigger_unique` ON `worktree_promotion_operations` (`trigger_run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `worktree_promotions_active_unique` ON `worktree_promotion_operations` (`session_id`) WHERE "worktree_promotion_operations"."status" IN ('pending_cutover','promoting','promoted');--> statement-breakpoint
CREATE TABLE `app_locale_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`preference` text DEFAULT 'system' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "app_locale_settings_singleton_check" CHECK(id = 1),
	CONSTRAINT "app_locale_settings_preference_check" CHECK(preference = 'system' OR (length(preference) BETWEEN 2 AND 35)),
	CONSTRAINT "app_locale_settings_revision_check" CHECK(revision >= 0)
);
--> statement-breakpoint
CREATE TABLE `app_setup_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`completed_at` text
);
--> statement-breakpoint
CREATE TABLE `app_update_notices` (
	`version` text PRIMARY KEY NOT NULL,
	`notified_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `app_update_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`auto_check` integer DEFAULT true NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`release_version` text,
	`release_published_at` text,
	`release_url` text,
	`checked_at` text,
	`retry_at` text
);
--> statement-breakpoint
CREATE TABLE `appearance_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`theme` text NOT NULL,
	`window_material` text NOT NULL,
	`material_opacity` integer NOT NULL,
	`text_size` text DEFAULT 'default' NOT NULL,
	`conversation_width` text DEFAULT 'standard' NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `conversation_image_assets` (
	`pending_receipt_id` text,
	`id` text PRIMARY KEY NOT NULL,
	`owner_key` text NOT NULL,
	`owner_session_id` text NOT NULL,
	`name` text NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`ready` integer DEFAULT false NOT NULL,
	`committed` integer DEFAULT false NOT NULL,
	`media_type` text,
	`width` integer,
	`height` integer,
	`sha256` text,
	`thumbnail_bytes` integer DEFAULT 0 NOT NULL,
	`storage_object_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `conversation_image_assets_owner_session_id_idx` ON `conversation_image_assets` (`owner_session_id`);--> statement-breakpoint
CREATE INDEX `conversation_image_assets_pending_receipt_id_idx` ON `conversation_image_assets` (`pending_receipt_id`) WHERE pending_receipt_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX `conversation_image_assets_owner_temp_idx` ON `conversation_image_assets` (`owner_key`) WHERE "conversation_image_assets"."committed" = 0;--> statement-breakpoint
CREATE INDEX `conversation_image_assets_temp_idx` ON `conversation_image_assets` (`updated_at`) WHERE "conversation_image_assets"."committed" = 0;--> statement-breakpoint
CREATE INDEX `conversation_image_assets_storage_object_idx` ON `conversation_image_assets` (`storage_object_id`);--> statement-breakpoint
CREATE TABLE `default_roles` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`is_builtin` integer DEFAULT false NOT NULL,
	`display_name` text NOT NULL,
	`specialty` text NOT NULL,
	`capability` text NOT NULL,
	`write_scope_json` text,
	`agent_id` text NOT NULL,
	`model` text,
	`effort` text,
	`speed` text DEFAULT 'native' NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`pinned_skills_json` text DEFAULT '[]' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "default_roles_pinned_skills_len_check" CHECK(octet_length(pinned_skills_json) <= 4096),
	CONSTRAINT "default_roles_is_builtin_check" CHECK(is_builtin IN (0, 1)),
	CONSTRAINT "default_roles_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "default_roles_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "default_roles_speed_check" CHECK(speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "default_roles_builtin_advisor_check" CHECK((is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only') OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `default_roles_slug_unique` ON `default_roles` (`slug`);--> statement-breakpoint
CREATE INDEX `default_roles_position_idx` ON `default_roles` (`position`,`id`);--> statement-breakpoint
CREATE TABLE `default_session_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`lead_agent_id` text NOT NULL,
	`lead_model` text,
	`lead_effort` text,
	`lead_speed` text DEFAULT 'native' NOT NULL,
	`lead_capability` text DEFAULT 'write' NOT NULL,
	`lead_instructions` text DEFAULT '' NOT NULL,
	`pinned_skills_json` text DEFAULT '[]' NOT NULL,
	`permission_mode` text,
	`running_message_policy` text DEFAULT 'next_round' NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "default_session_settings_pinned_skills_len_check" CHECK(octet_length(pinned_skills_json) <= 4096),
	CONSTRAINT "default_session_settings_lead_agent_check" CHECK(lead_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "default_session_settings_lead_speed_check" CHECK(lead_speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "default_session_settings_lead_capability_check" CHECK(lead_capability IN ('read_only', 'write')),
	CONSTRAINT "default_session_settings_lead_instructions_len_check" CHECK(octet_length(lead_instructions) <= 16384),
	CONSTRAINT "default_session_settings_permission_mode_check" CHECK(permission_mode IS NULL OR permission_mode IN ('native', 'ask', 'auto', 'full'))
);
--> statement-breakpoint
CREATE TABLE `native_presence_metadata` (
	`id` integer PRIMARY KEY NOT NULL,
	`opening_ordinal` integer DEFAULT 0 NOT NULL,
	`attention_total` integer DEFAULT 0 NOT NULL,
	`initialized` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pact_schema_meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pact_skill_preferences` (
	`scope_key` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`approved_content_hash` text,
	`source_json` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`scope_key`, `name`),
	CONSTRAINT "pact_skill_preferences_enabled_check" CHECK(enabled IN (0, 1)),
	CONSTRAINT "pact_skill_preferences_source_check" CHECK(source_json IS NULL OR octet_length(source_json) <= 4096)
);
--> statement-breakpoint
CREATE TABLE `runtime_cli_paths` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`executable_path` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `runtime_cli_preferences` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "runtime_cli_preferences_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "runtime_cli_preferences_enabled_check" CHECK(enabled IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `runtime_cli_readiness_cache` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`executable_path` text,
	`version` text,
	`agent_info_version` text,
	`acp_version` text,
	`fingerprint_json` text,
	`detail_code` text,
	`detail_params_json` text,
	`checked_at` text NOT NULL,
	CONSTRAINT "runtime_cli_readiness_cache_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "runtime_cli_readiness_cache_state_check" CHECK(state IN ('ready', 'missing', 'unsupported_version', 'authentication_required', 'startup_failed', 'cannot_verify'))
);
--> statement-breakpoint
CREATE TABLE `session_catalog_revisions` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `managed_worktree_roots` (
	`root_key` text PRIMARY KEY NOT NULL,
	`raw_path` text NOT NULL,
	`canonical_path` text NOT NULL,
	`layout_family` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `project_default_roles` (
	`project_id` text NOT NULL,
	`id` text NOT NULL,
	`slug` text NOT NULL,
	`is_builtin` integer DEFAULT false NOT NULL,
	`display_name` text NOT NULL,
	`specialty` text NOT NULL,
	`capability` text NOT NULL,
	`write_scope_json` text,
	`agent_id` text NOT NULL,
	`model` text,
	`effort` text,
	`speed` text DEFAULT 'native' NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`pinned_skills_json` text DEFAULT '[]' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`project_id`, `id`),
	FOREIGN KEY (`project_id`) REFERENCES `project_session_defaults`(`project_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_default_roles_pinned_skills_len_check" CHECK(octet_length(pinned_skills_json) <= 4096),
	CONSTRAINT "project_default_roles_is_builtin_check" CHECK(is_builtin IN (0, 1)),
	CONSTRAINT "project_default_roles_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "project_default_roles_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "project_default_roles_speed_check" CHECK(speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "project_default_roles_builtin_advisor_check" CHECK((is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only') OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_default_roles_project_slug_unique` ON `project_default_roles` (`project_id`,`slug`);--> statement-breakpoint
CREATE INDEX `project_default_roles_project_position_idx` ON `project_default_roles` (`project_id`,`position`,`id`);--> statement-breakpoint
CREATE TABLE `project_scripts` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`command` text NOT NULL,
	`icon` text DEFAULT 'play' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`last_used_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_scripts_icon_check" CHECK(icon IN ('play','test','lint','build','configure','debug'))
);
--> statement-breakpoint
CREATE INDEX `idx_project_scripts_project` ON `project_scripts` (`project_id`,`sort_order`,`id`);--> statement-breakpoint
CREATE TABLE `project_session_defaults` (
	`project_id` text PRIMARY KEY NOT NULL,
	`lead_agent_id` text NOT NULL,
	`lead_model` text,
	`lead_effort` text,
	`lead_speed` text DEFAULT 'native' NOT NULL,
	`lead_capability` text DEFAULT 'write' NOT NULL,
	`lead_instructions` text DEFAULT '' NOT NULL,
	`pinned_skills_json` text DEFAULT '[]' NOT NULL,
	`permission_mode` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_session_defaults_pinned_skills_len_check" CHECK(octet_length(pinned_skills_json) <= 4096),
	CONSTRAINT "project_session_defaults_lead_agent_check" CHECK(lead_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "project_session_defaults_lead_speed_check" CHECK(lead_speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "project_session_defaults_lead_capability_check" CHECK(lead_capability IN ('read_only', 'write')),
	CONSTRAINT "project_session_defaults_lead_instructions_len_check" CHECK(octet_length(lead_instructions) <= 16384),
	CONSTRAINT "project_session_defaults_permission_mode_check" CHECK(permission_mode IS NULL OR permission_mode IN ('native', 'ask', 'auto', 'full'))
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`directory_path` text NOT NULL,
	`kind` text NOT NULL,
	`created_at` text NOT NULL,
	`archived_at` text,
	`needs_attention_count` integer DEFAULT 0 NOT NULL,
	`session_group_revision` integer DEFAULT 0 NOT NULL,
	`next_session_group_ordinal` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_directory_path_unique` ON `projects` (`directory_path`);--> statement-breakpoint
CREATE TABLE `session_group_members` (
	`session_id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`group_id` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`session_id`,`project_id`) REFERENCES `sessions`(`id`,`project_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`,`project_id`) REFERENCES `session_groups`(`id`,`project_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_group_members_position_unique` ON `session_group_members` (`group_id`,`project_id`,`position`);--> statement-breakpoint
CREATE TABLE `session_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`creation_ordinal` integer NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`position` integer NOT NULL,
	`collapsed` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_groups_id_project_unique` ON `session_groups` (`id`,`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_groups_project_creation_ordinal_unique` ON `session_groups` (`project_id`,`creation_ordinal`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_groups_project_position_unique` ON `session_groups` (`project_id`,`position`);--> statement-breakpoint
CREATE INDEX `session_groups_project_position_id_idx` ON `session_groups` (`project_id`,`position`,`id`);--> statement-breakpoint
CREATE TABLE `session_open_operations` (
	`opening_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `session_open_operations_session_id_idx` ON `session_open_operations` (`session_id`);--> statement-breakpoint
CREATE TABLE `session_roles` (
	`id` text NOT NULL,
	`session_id` text NOT NULL,
	`slug` text NOT NULL,
	`is_builtin` integer DEFAULT false NOT NULL,
	`definition_revision` integer DEFAULT 1 NOT NULL,
	`display_name` text NOT NULL,
	`specialty` text NOT NULL,
	`capability` text NOT NULL,
	`write_scope_json` text,
	`agent_id` text NOT NULL,
	`model` text,
	`effort` text,
	`speed` text DEFAULT 'native' NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`pinned_skills_json` text DEFAULT '[]' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`retired_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "session_roles_pinned_skills_len_check" CHECK(octet_length(pinned_skills_json) <= 4096),
	CONSTRAINT "session_roles_is_builtin_check" CHECK(is_builtin IN (0, 1)),
	CONSTRAINT "session_roles_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "session_roles_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "session_roles_speed_check" CHECK(speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "session_roles_builtin_advisor_check" CHECK((is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only' AND retired_at IS NULL) OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_roles_active_slug_unique` ON `session_roles` (`session_id`,`slug`) WHERE "session_roles"."retired_at" IS NULL;--> statement-breakpoint
CREATE INDEX `session_roles_active_position_idx` ON `session_roles` (`session_id`,`position`,`id`) WHERE "session_roles"."retired_at" IS NULL;--> statement-breakpoint
CREATE TABLE `session_settings_revisions` (
	`session_id` text NOT NULL,
	`revision` integer NOT NULL,
	`lead_agent_id` text NOT NULL,
	`lead_model` text,
	`lead_effort` text,
	`lead_speed` text DEFAULT 'native' NOT NULL,
	`lead_permission_mode` text DEFAULT 'ask' NOT NULL,
	`lead_capability` text DEFAULT 'write' NOT NULL,
	`lead_instructions` text DEFAULT '' NOT NULL,
	`pinned_skills_json` text DEFAULT '[]' NOT NULL,
	`running_message_policy` text DEFAULT 'next_round' NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `revision`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "session_settings_revisions_pinned_skills_len_check" CHECK(octet_length(pinned_skills_json) <= 4096),
	CONSTRAINT "session_settings_revisions_lead_agent_check" CHECK(lead_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "session_settings_revisions_lead_speed_check" CHECK(lead_speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "session_settings_revisions_lead_perm_check" CHECK(lead_permission_mode IN ('native', 'ask', 'auto', 'full')),
	CONSTRAINT "session_settings_revisions_lead_capability_check" CHECK(lead_capability IN ('read_only', 'write')),
	CONSTRAINT "session_settings_revisions_lead_instructions_len_check" CHECK(octet_length(lead_instructions) <= 16384)
);
--> statement-breakpoint
CREATE TABLE `session_worktrees` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`canonical_path` text NOT NULL,
	`layout_version` text,
	`managed_root` text,
	`checkout_top_level` text,
	`branch_name` text NOT NULL,
	`base_ref` text NOT NULL,
	`base_commit_oid` text,
	`pre_merge_base_oid` text,
	`merged_commit_oid` text,
	`merged_worktree_head_oid` text,
	`merged_at` text,
	`last_main_delivery_at` text,
	`previous_merge_json` text,
	`pending_delivery_json` text,
	`status` text DEFAULT 'creating' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`removed_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "session_worktrees_status_check" CHECK(status IN ('creating', 'active', 'preserved', 'missing', 'removing', 'removed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_worktrees_live_checkout_top_level_unique` ON `session_worktrees` (`checkout_top_level`) WHERE "session_worktrees"."checkout_top_level" IS NOT NULL AND "session_worktrees"."status" <> 'removed';--> statement-breakpoint
CREATE UNIQUE INDEX `session_worktrees_canonical_path_live_unique` ON `session_worktrees` (`canonical_path`) WHERE "session_worktrees"."status" <> 'removed';--> statement-breakpoint
CREATE INDEX `session_worktrees_project_status_idx` ON `session_worktrees` (`project_id`,`status`,`updated_at`,`id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`title_source` text DEFAULT 'placeholder' NOT NULL,
	`status` text NOT NULL,
	`settings_revision` integer NOT NULL,
	`last_seen_message_sequence` integer,
	`last_opened_ordinal` integer,
	`workspace_visible` integer DEFAULT true NOT NULL,
	`sidebar_hidden` integer DEFAULT false NOT NULL,
	`needs_attention` integer DEFAULT false NOT NULL,
	`jump_list_suppressed` integer DEFAULT false NOT NULL,
	`jump_list_removal_observed` integer DEFAULT false NOT NULL,
	`queue_enabled` integer DEFAULT true NOT NULL,
	`queue_revision` integer DEFAULT 0 NOT NULL,
	`intent_revision` integer DEFAULT 0 NOT NULL,
	`next_message_sequence` integer DEFAULT 0 NOT NULL,
	`queue_pause_reason` text,
	`comments_revision` integer DEFAULT 0 NOT NULL,
	`parent_session_id` text,
	`side_chat_origin` text,
	`anchor_cutoff_id` text,
	`anchor_message_id` text,
	`anchor_quote` text,
	`anchor_quote_preview` text,
	`anchor_start_offset` integer,
	`anchor_end_offset` integer,
	`worktree_id` text,
	`auto_approve_read_only_delegations` integer DEFAULT false NOT NULL,
	`auto_approve_write_grants_json` text DEFAULT '[]' NOT NULL,
	`delegation_limit_disabled` integer DEFAULT false NOT NULL,
	`mutation_seq` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`archived_at` text,
	`pinned_at` text,
	`workspace_generation` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`parent_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`worktree_id`) REFERENCES `session_worktrees`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "sessions_side_chat_origin_check" CHECK((CASE WHEN ((parent_session_id IS NULL AND side_chat_origin IS NULL AND anchor_cutoff_id IS NULL AND anchor_message_id IS NULL AND anchor_quote IS NULL AND anchor_quote_preview IS NULL AND anchor_start_offset IS NULL AND anchor_end_offset IS NULL) OR (parent_session_id IS NOT NULL AND parent_session_id <> id AND side_chat_origin = 'selection' AND anchor_cutoff_id IS NOT NULL AND anchor_message_id IS NOT NULL AND anchor_quote IS NOT NULL AND anchor_quote_preview IS NOT NULL AND anchor_start_offset IS NOT NULL AND anchor_end_offset IS NOT NULL AND anchor_start_offset >= 0 AND anchor_end_offset > anchor_start_offset) OR (parent_session_id IS NOT NULL AND parent_session_id <> id AND side_chat_origin = 'btw' AND anchor_cutoff_id IS NOT NULL AND anchor_message_id IS NULL AND anchor_quote IS NULL AND anchor_quote_preview IS NULL AND anchor_start_offset IS NULL AND anchor_end_offset IS NULL)) THEN 1 ELSE 0 END) = 1)
);
--> statement-breakpoint
CREATE INDEX `sessions_project_pinned_idx` ON `sessions` (`project_id`,`pinned_at`,`id`) WHERE "sessions"."pinned_at" IS NOT NULL AND "sessions"."parent_session_id" IS NULL AND "sessions"."status" <> 'archived';--> statement-breakpoint
CREATE INDEX `sessions_native_recent_idx` ON `sessions` (`last_opened_ordinal`,`id`) WHERE "sessions"."workspace_visible" = 1 AND "sessions"."needs_attention" = 0 AND "sessions"."last_opened_ordinal" IS NOT NULL AND "sessions"."parent_session_id" IS NULL;--> statement-breakpoint
CREATE INDEX `sessions_native_attention_idx` ON `sessions` (`last_opened_ordinal`,`id`) WHERE "sessions"."workspace_visible" = 1 AND "sessions"."needs_attention" = 1;--> statement-breakpoint
CREATE INDEX `sessions_project_native_work_idx` ON `sessions` (`project_id`,`id`);--> statement-breakpoint
CREATE INDEX `sessions_project_created_id_active_idx` ON `sessions` (`project_id`,`created_at`,`id`) WHERE "sessions"."status" <> 'archived';--> statement-breakpoint
CREATE INDEX `sessions_project_live_root_updated_idx` ON `sessions` (`project_id`,`updated_at`,`id`) WHERE "sessions"."parent_session_id" IS NULL AND "sessions"."archived_at" IS NULL AND "sessions"."status" <> 'archived';--> statement-breakpoint
CREATE INDEX `sessions_live_root_updated_idx` ON `sessions` (`updated_at`,`id`) WHERE "sessions"."parent_session_id" IS NULL AND "sessions"."archived_at" IS NULL AND "sessions"."status" <> 'archived';--> statement-breakpoint
CREATE INDEX `sessions_parent_created_id_idx` ON `sessions` (`parent_session_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `sessions_worktree_references_idx` ON `sessions` (`worktree_id`) WHERE "sessions"."worktree_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_active_worktree_unique` ON `sessions` (`worktree_id`) WHERE "sessions"."worktree_id" IS NOT NULL AND "sessions"."parent_session_id" IS NULL AND "sessions"."archived_at" IS NULL AND "sessions"."status" <> 'archived';--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_id_project_unique` ON `sessions` (`id`,`project_id`);--> statement-breakpoint
CREATE TABLE `side_chat_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`session_id` text NOT NULL,
	`target_session_id` text NOT NULL,
	`request_sha256` text NOT NULL,
	`receipt_json` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `side_chat_operations_session_kind_idx` ON `side_chat_operations` (`session_id`,`kind`);--> statement-breakpoint
CREATE INDEX `side_chat_operations_target_kind_idx` ON `side_chat_operations` (`target_session_id`,`kind`);--> statement-breakpoint
CREATE TABLE `workspace_archive_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text,
	`owner_id` text NOT NULL,
	`state` text NOT NULL,
	`preview_json` text NOT NULL,
	`results_json` text DEFAULT '[]' NOT NULL,
	`message` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `workspace_archive_operations_session_id_idx` ON `workspace_archive_operations` (`session_id`);--> statement-breakpoint
CREATE INDEX `workspace_archive_operations_project_id_idx` ON `workspace_archive_operations` (`project_id`);--> statement-breakpoint
CREATE INDEX `workspace_archive_scope_active_idx` ON `workspace_archive_operations` (`project_id`,`session_id`) WHERE "workspace_archive_operations"."state" IN ('stopping', 'unresolved');--> statement-breakpoint
CREATE INDEX `workspace_archive_owner_prepared_idx` ON `workspace_archive_operations` (`owner_id`) WHERE "workspace_archive_operations"."state" = 'prepared';--> statement-breakpoint
CREATE TABLE `search_backfill_state` (
	`source_kind` text PRIMARY KEY NOT NULL,
	`cursor_key` text DEFAULT '' NOT NULL,
	`completed` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `search_documents` (
	`doc_id` integer PRIMARY KEY NOT NULL,
	`entity_kind` text NOT NULL,
	`entity_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text,
	`parent_session_id` text,
	`message_id` text,
	`message_sequence` integer,
	`run_id` text,
	`file_path` text,
	`line_number` integer,
	`title` text NOT NULL,
	`subtitle` text DEFAULT '' NOT NULL,
	`body_text` text NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`is_archived` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `search_documents_entity_unique` ON `search_documents` (`entity_kind`,`entity_id`);--> statement-breakpoint
CREATE INDEX `search_documents_project_archived_updated_idx` ON `search_documents` (`project_id`,`is_archived`,`updated_at`,`doc_id`);--> statement-breakpoint
CREATE INDEX `search_documents_archived_updated_idx` ON `search_documents` (`is_archived`,`updated_at`,`doc_id`);--> statement-breakpoint
CREATE INDEX `search_documents_project_updated_idx` ON `search_documents` (`project_id`,`updated_at`,`doc_id`);--> statement-breakpoint
CREATE INDEX `search_documents_project_kind_archived_updated_idx` ON `search_documents` (`project_id`,`entity_kind`,`is_archived`,`updated_at`,`doc_id`);--> statement-breakpoint
CREATE INDEX `search_documents_session_kind_idx` ON `search_documents` (`session_id`,`entity_kind`);--> statement-breakpoint
CREATE TABLE `session_checkpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text,
	`sequence` integer NOT NULL,
	`kind` text NOT NULL,
	`ref_name` text NOT NULL,
	`commit_oid` text NOT NULL,
	`tree_oid` text NOT NULL,
	`head_commit_oid` text,
	`pinned` integer DEFAULT false NOT NULL,
	`source_checkpoint_id` text,
	`root_device` text,
	`root_inode` text,
	`skipped_paths_json` text DEFAULT '[]' NOT NULL,
	`incomplete` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`workspace_generation` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `session_checkpoints_run_id_idx` ON `session_checkpoints` (`run_id`);--> statement-breakpoint
CREATE INDEX `session_checkpoints_generation_idx` ON `session_checkpoints` (`session_id`,`workspace_generation`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_checkpoints_session_sequence_unique` ON `session_checkpoints` (`session_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_checkpoints_project_ref_unique` ON `session_checkpoints` (`project_id`,`ref_name`);--> statement-breakpoint
CREATE INDEX `session_checkpoints_project_tree_idx` ON `session_checkpoints` (`project_id`,`tree_oid`);--> statement-breakpoint
CREATE INDEX `session_checkpoints_session_created_idx` ON `session_checkpoints` (`session_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `workspace_change_sets` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`session_id` text NOT NULL,
	`project_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`root` text NOT NULL,
	`root_device` text,
	`root_inode` text,
	`pre_checkpoint_id` text,
	`post_checkpoint_id` text,
	`pre_tree_oid` text,
	`post_tree_oid` text,
	`state` text DEFAULT 'recording' NOT NULL,
	`file_count` integer DEFAULT 0 NOT NULL,
	`additions` integer DEFAULT 0 NOT NULL,
	`deletions` integer DEFAULT 0 NOT NULL,
	`undo_unavailable_reason` text,
	`undo_unavailable_code` text,
	`effects_uncertain` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`finalized_at` text,
	`projection_pending` integer DEFAULT true NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`workspace_generation` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`pre_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`post_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "workspace_change_sets_undo_code_check" CHECK(undo_unavailable_code IS NULL OR undo_unavailable_code IN ('concurrent_write_overlap','inherited_history','earlier_workspace','file_limit_exceeded','recording_interrupted','snapshot_aged_out','snapshot_unavailable')),
	CONSTRAINT "workspace_change_sets_undo_parity_check" CHECK((undo_unavailable_reason IS NULL) = (undo_unavailable_code IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_change_sets_run_id_unique` ON `workspace_change_sets` (`run_id`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_pre_checkpoint_id_idx` ON `workspace_change_sets` (`pre_checkpoint_id`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_post_checkpoint_id_idx` ON `workspace_change_sets` (`post_checkpoint_id`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_root_state_idx` ON `workspace_change_sets` (`root`,`state`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_root_finalized_idx` ON `workspace_change_sets` (`root`,`finalized_at`) WHERE "workspace_change_sets"."state" != 'undone' AND "workspace_change_sets"."file_count" > 0 AND "workspace_change_sets"."finalized_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `workspace_change_sets_recording_session_idx` ON `workspace_change_sets` (`session_id`) WHERE "workspace_change_sets"."state" = 'recording';--> statement-breakpoint
CREATE INDEX `workspace_change_sets_generation_idx` ON `workspace_change_sets` (`session_id`,`workspace_generation`,`created_at`) WHERE "workspace_change_sets"."state" != 'undone' AND "workspace_change_sets"."file_count" > 0;--> statement-breakpoint
CREATE INDEX `workspace_change_sets_session_created_idx` ON `workspace_change_sets` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_session_active_created_idx` ON `workspace_change_sets` (`session_id`,`created_at`) WHERE "workspace_change_sets"."state" != 'undone' AND "workspace_change_sets"."file_count" > 0;--> statement-breakpoint
CREATE INDEX `workspace_change_sets_project_pre_tree_idx` ON `workspace_change_sets` (`project_id`,`pre_tree_oid`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_project_post_tree_idx` ON `workspace_change_sets` (`project_id`,`post_tree_oid`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_reconcile_id_idx` ON `workspace_change_sets` (`id`) WHERE "workspace_change_sets"."projection_pending" = 1 OR "workspace_change_sets"."state" = 'recording' OR "workspace_change_sets"."finalized_at" IS NULL;--> statement-breakpoint
CREATE TABLE `workspace_file_changes` (
	`change_set_id` text NOT NULL,
	`path` text NOT NULL,
	`previous_path` text,
	`kind` text NOT NULL,
	`before_blob_oid` text,
	`before_sha256` text,
	`before_bytes` integer NOT NULL,
	`before_mode` integer NOT NULL,
	`after_blob_oid` text,
	`after_sha256` text,
	`after_bytes` integer NOT NULL,
	`after_mode` integer NOT NULL,
	`additions` integer,
	`deletions` integer,
	`hidden` integer DEFAULT false NOT NULL,
	`undone` integer DEFAULT false NOT NULL,
	`reason` text,
	PRIMARY KEY(`change_set_id`, `path`),
	FOREIGN KEY (`change_set_id`) REFERENCES `workspace_change_sets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_file_changes_changeset_previous_path_idx` ON `workspace_file_changes` (`change_set_id`,`previous_path`) WHERE "workspace_file_changes"."previous_path" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `workspace_restore_ops` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`change_set_id` text,
	`kind` text NOT NULL,
	`status` text DEFAULT 'applying' NOT NULL,
	`root` text NOT NULL,
	`root_device` text,
	`root_inode` text,
	`protective_checkpoint_id` text,
	`target_checkpoint_id` text,
	`targets_json` text DEFAULT '[]' NOT NULL,
	`reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`change_set_id`) REFERENCES `workspace_change_sets`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`protective_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`target_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_session_id_idx` ON `workspace_restore_ops` (`session_id`);--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_project_id_idx` ON `workspace_restore_ops` (`project_id`);--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_change_set_id_idx` ON `workspace_restore_ops` (`change_set_id`);--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_target_checkpoint_id_idx` ON `workspace_restore_ops` (`target_checkpoint_id`);--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_protective_checkpoint_id_idx` ON `workspace_restore_ops` (`protective_checkpoint_id`);--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_root_status_idx` ON `workspace_restore_ops` (`root`,`status`);--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_root_completed_idx` ON `workspace_restore_ops` (`root`,`updated_at`) WHERE "workspace_restore_ops"."status" = 'completed';--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_status_idx` ON `workspace_restore_ops` (`status`);--> statement-breakpoint
CREATE TABLE `workspace_review_decisions` (
	`session_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`file_path` text NOT NULL,
	`hunk_key` text NOT NULL,
	`decision` text NOT NULL,
	`base_hash` text,
	`modified_hash` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `scope_key`, `file_path`, `hunk_key`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE VIRTUAL TABLE `search_fts` USING fts5(
	title,
	subtitle,
	body_text,
	content='search_documents',
	content_rowid='doc_id',
	tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `conversation_messages_cutoff_preserve_before_delete` BEFORE DELETE ON `conversation_messages` FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM `sessions` s WHERE s.`id` = OLD.`session_id`)
 AND EXISTS (
   SELECT 1 FROM `conversation_cutoffs` c
   WHERE c.`source_session_id` = OLD.`session_id`
     AND c.`max_message_sequence` >= OLD.`sequence`
 )
 AND NOT EXISTS (
   SELECT 1 FROM `conversation_cutoff_revisions` r
   WHERE r.`source_session_id` = OLD.`session_id`
     AND r.`preserved_message_id` = OLD.`id`
     AND r.`valid_up_to_mutation_seq` >= (
       SELECT max(c2.`session_mutation_seq`) FROM `conversation_cutoffs` c2
       WHERE c2.`source_session_id` = OLD.`session_id`
         AND c2.`max_message_sequence` >= OLD.`sequence`
     )
 )
BEGIN
  INSERT INTO `conversation_cutoff_revisions` (
    `id`,
    `source_session_id`,
    `message_id`,
    `preserved_message_id`,
    `message_sequence`,
    `role`,
    `agent_id`,
    `message_created_at`,
    `valid_up_to_mutation_seq`,
    `state`,
    `is_visible`,
    `content_inline`,
    `body_input_id`,
    `created_at`
  )
  VALUES (
    lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
    OLD.`session_id`,
    OLD.`id`,
    OLD.`id`,
    OLD.`sequence`,
    OLD.`role`,
    OLD.`agent_id`,
    OLD.`created_at`,
    (
      SELECT max(c3.`session_mutation_seq`) FROM `conversation_cutoffs` c3
      WHERE c3.`source_session_id` = OLD.`session_id`
        AND c3.`max_message_sequence` >= OLD.`sequence`
    ),
    CASE WHEN OLD.`state` = 'streaming' THEN 'incomplete' ELSE OLD.`state` END,
    OLD.`is_visible`,
    OLD.`content` || coalesce((SELECT group_concat(text, '') FROM (SELECT text FROM conversation_message_chunks WHERE message_id = OLD.id ORDER BY offset)), ''),
    NULL,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
END;
--> statement-breakpoint
CREATE TRIGGER `conversation_messages_next_seq_after_insert` AFTER INSERT ON `conversation_messages` FOR EACH ROW
BEGIN
  UPDATE `sessions`
  SET `next_message_sequence` = max(`next_message_sequence`, NEW.`sequence` + 1)
  WHERE `id` = NEW.`session_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `conversation_messages_origin_mutex_insert_check` BEFORE INSERT ON `conversation_messages` FOR EACH ROW
WHEN NEW.`origin_side_chat_json` IS NOT NULL AND NEW.`origin_cross_session_json` IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'CHECK constraint failed: conversation_messages_origin_mutex');
END;
--> statement-breakpoint
CREATE TRIGGER `conversation_messages_origin_mutex_update_check` BEFORE UPDATE ON `conversation_messages` FOR EACH ROW
WHEN NEW.`origin_side_chat_json` IS NOT NULL AND NEW.`origin_cross_session_json` IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'CHECK constraint failed: conversation_messages_origin_mutex');
END;
--> statement-breakpoint
CREATE TRIGGER `default_roles_protect_builtin_delete`
BEFORE DELETE ON `default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1
BEGIN
	SELECT RAISE(ABORT, 'cannot delete built-in advisor role');
END;
--> statement-breakpoint
CREATE TRIGGER `default_roles_protect_builtin_update`
BEFORE UPDATE ON `default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND (
	NEW.`is_builtin` <> 1
	OR NEW.`id` <> 'builtin:advisor'
	OR NEW.`slug` <> 'advisor'
	OR NEW.`capability` <> 'read_only'
)
BEGIN
	SELECT RAISE(ABORT, 'cannot mutate protected built-in advisor fields');
END;
--> statement-breakpoint
CREATE TRIGGER delegation_snapshot_delete AFTER DELETE ON role_delegations
WHEN OLD.status IN ('queued_on_turn','approved','awaiting_approval','running')
BEGIN
  DELETE FROM delegation_role_snapshots
  WHERE session_id = OLD.session_id AND role_id = OLD.target_role_id AND revision = OLD.target_role_revision
    AND NOT EXISTS (
      SELECT 1 FROM role_delegations
      WHERE session_id = OLD.session_id AND target_role_id = OLD.target_role_id
        AND target_role_revision = OLD.target_role_revision
        AND status IN ('queued_on_turn','approved','awaiting_approval','running')
    );
END;
--> statement-breakpoint
CREATE TRIGGER delegation_snapshot_settle AFTER UPDATE OF status ON role_delegations
WHEN OLD.status IN ('queued_on_turn','approved','awaiting_approval','running') AND NEW.status NOT IN ('queued_on_turn','approved','awaiting_approval','running')
BEGIN
  DELETE FROM delegation_role_snapshots
  WHERE session_id = OLD.session_id AND role_id = OLD.target_role_id AND revision = OLD.target_role_revision
    AND NOT EXISTS (
      SELECT 1 FROM role_delegations
      WHERE session_id = OLD.session_id AND target_role_id = OLD.target_role_id
        AND target_role_revision = OLD.target_role_revision
        AND status IN ('queued_on_turn','approved','awaiting_approval','running')
    );
END;
--> statement-breakpoint
CREATE TRIGGER `project_default_roles_protect_builtin_delete`
BEFORE DELETE ON `project_default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND EXISTS (SELECT 1 FROM `project_session_defaults` WHERE `project_id` = OLD.`project_id`)
BEGIN
	SELECT RAISE(ABORT, 'cannot delete built-in advisor role');
END;
--> statement-breakpoint
CREATE TRIGGER `project_default_roles_protect_builtin_update`
BEFORE UPDATE ON `project_default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND (
	NEW.`is_builtin` <> 1
	OR NEW.`id` <> 'builtin:advisor'
	OR NEW.`project_id` <> OLD.`project_id`
	OR NEW.`slug` <> 'advisor'
	OR NEW.`capability` <> 'read_only'
)
BEGIN
	SELECT RAISE(ABORT, 'cannot mutate protected built-in advisor fields');
END;
--> statement-breakpoint
CREATE TRIGGER release_unsent_triage_escalation
AFTER UPDATE OF status,dispatch_phase,native_effects_state,native_effects_reason ON agent_runs
WHEN NEW.run_purpose='ordinary' AND NEW.status IN ('failed','interrupted')
 AND coalesce(NEW.failure_kind,'')<>'unknown_delivery' AND NEW.native_turn_id IS NULL AND NEW.native_outcome IS NULL AND NEW.dispatch_phase IN ('not_sent','rejected')
 AND (NEW.native_effects_state='not_dispatched' OR (NEW.native_effects_state='settled'
      AND NEW.native_effects_reason IN ('workflow_input_withheld','native_turn_not_started')))
 AND EXISTS(SELECT 1 FROM agent_event_journal WHERE run_id=NEW.id AND event_type='delegation.triage_escalation')
BEGIN
  UPDATE incremental_triages SET lead_run_id=NULL, phase='waiting'
    WHERE session_id=NEW.session_id AND lead_run_id=NEW.id AND phase='escalated';
END;
--> statement-breakpoint
CREATE TRIGGER release_unsent_user_results AFTER UPDATE OF lead_delivery_state ON result_deliveries
WHEN NEW.lead_delivery_state='pending' AND NEW.revoked_at IS NULL AND OLD.lead_delivery_state IN ('claimed','unknown')
 AND EXISTS(SELECT 1 FROM agent_runs WHERE id=OLD.delivery_run_id AND run_purpose='ordinary')
BEGIN
  UPDATE role_delegations SET resume_claimed_at=NULL WHERE id=OLD.task_id AND resume_lead_run_id IS NULL;
  UPDATE incremental_triages SET lead_run_id=NULL WHERE session_id=OLD.session_id AND lead_run_id=OLD.delivery_run_id;
END;
--> statement-breakpoint
CREATE TRIGGER result_delivery_insert AFTER INSERT ON role_delegations
WHEN NEW.status IN ('completed','failed','declined','cancelled')
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
  INSERT INTO result_deliveries(session_id,task_id,origin_run_id,intent_revision,result_revision,lead_delivery_state)
  VALUES(NEW.session_id, NEW.id, NEW.parent_run_id, NEW.intent_revision,
    coalesce((SELECT max(result_revision) FROM result_deliveries WHERE task_id=NEW.id),0)+1,
    CASE WHEN NEW.status='cancelled' OR (NEW.resume_claimed_at IS NOT NULL AND NEW.resume_failed_at IS NULL)
      THEN 'superseded' ELSE 'pending' END);
END;
--> statement-breakpoint
CREATE TRIGGER result_delivery_receipt AFTER UPDATE OF dispatch_phase,native_turn_id,failure_kind,native_effects_state ON agent_runs
WHEN NEW.run_purpose='delegation_synthesis' AND NEW.fork_source_run_id IS NULL
  AND NEW.role_id='lead' AND NEW.role_persistence='persistent'
BEGIN
  UPDATE result_deliveries SET lead_delivery_state=CASE
    WHEN NEW.dispatch_phase='accepted' OR (NEW.dispatch_phase='ended' AND NEW.native_turn_id IS NOT NULL)
      THEN 'accepted'
    WHEN NEW.dispatch_phase IN ('possibly_sent','ended') OR NEW.failure_kind='unknown_delivery'
      OR NEW.native_effects_state='unknown'
      THEN 'unknown'
    ELSE lead_delivery_state END
  WHERE delivery_run_id=NEW.id AND session_id=NEW.session_id AND lead_delivery_state IN ('claimed','unknown');
END;
--> statement-breakpoint
CREATE TRIGGER result_delivery_reopen AFTER UPDATE OF status ON role_delegations
WHEN OLD.status IN ('completed','failed','declined','cancelled') AND NEW.status NOT IN ('completed','failed','declined','cancelled')
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
END;
--> statement-breakpoint
CREATE TRIGGER result_delivery_revoke AFTER UPDATE OF resume_failed_at ON role_delegations
WHEN NEW.resume_failed_at IS NULL AND NEW.resume_claimed_at IS NOT NULL
  AND NEW.resume_lead_run_id IS NULL AND OLD.resume_lead_run_id IS NULL
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
END;
--> statement-breakpoint
CREATE TRIGGER result_delivery_settle
AFTER UPDATE OF status, result_summary, outcome_kind, outcome_code, outcome_reason ON role_delegations
WHEN NEW.status IN ('completed','failed','declined','cancelled') AND (
  OLD.status<>NEW.status OR OLD.result_summary IS NOT NEW.result_summary
  OR OLD.outcome_kind IS NOT NEW.outcome_kind OR OLD.outcome_code IS NOT NEW.outcome_code
  -- A reason-only correction can revise a pending result. Keep any existing receipt or claim.
  OR (OLD.outcome_reason IS NOT NEW.outcome_reason AND
    (SELECT lead_delivery_state FROM result_deliveries WHERE task_id=NEW.id
     ORDER BY result_revision DESC LIMIT 1)='pending')
)
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
  INSERT INTO result_deliveries(session_id,task_id,origin_run_id,intent_revision,result_revision,lead_delivery_state)
  VALUES(NEW.session_id, NEW.id, NEW.parent_run_id, NEW.intent_revision,
    coalesce((SELECT max(result_revision) FROM result_deliveries WHERE task_id=NEW.id),0)+1,
    CASE WHEN NEW.status='cancelled' OR (NEW.resume_claimed_at IS NOT NULL AND NEW.resume_failed_at IS NULL)
      THEN 'superseded' ELSE 'pending' END);
END;
--> statement-breakpoint
CREATE TRIGGER `search_documents_fts_ad` AFTER DELETE ON `search_documents` BEGIN
	INSERT INTO `search_fts`(`search_fts`, `rowid`, `title`, `subtitle`, `body_text`)
	VALUES ('delete', old.`doc_id`, old.`title`, old.`subtitle`, old.`body_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `search_documents_fts_ai` AFTER INSERT ON `search_documents` BEGIN
	INSERT INTO `search_fts`(`rowid`, `title`, `subtitle`, `body_text`)
	VALUES (new.`doc_id`, new.`title`, new.`subtitle`, new.`body_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `search_documents_fts_au` AFTER UPDATE OF `title`, `subtitle`, `body_text` ON `search_documents` BEGIN
	INSERT INTO `search_fts`(`search_fts`, `rowid`, `title`, `subtitle`, `body_text`)
	VALUES ('delete', old.`doc_id`, old.`title`, old.`subtitle`, old.`body_text`);
	INSERT INTO `search_fts`(`rowid`, `title`, `subtitle`, `body_text`)
	VALUES (new.`doc_id`, new.`title`, new.`subtitle`, new.`body_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `session_roles_protect_builtin_delete`
BEFORE DELETE ON `session_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND EXISTS (SELECT 1 FROM `sessions` WHERE `id` = OLD.`session_id`)
BEGIN
	SELECT RAISE(ABORT, 'cannot delete built-in advisor role');
END;
--> statement-breakpoint
CREATE TRIGGER `session_roles_protect_builtin_update`
BEFORE UPDATE ON `session_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND (
	NEW.`is_builtin` <> 1
	OR NEW.`id` <> 'builtin:advisor'
	OR NEW.`session_id` <> OLD.`session_id`
	OR NEW.`slug` <> 'advisor'
	OR NEW.`capability` <> 'read_only'
	OR NEW.`retired_at` IS NOT NULL
)
BEGIN
	SELECT RAISE(ABORT, 'cannot mutate protected built-in advisor fields');
END;
--> statement-breakpoint
CREATE TRIGGER `sessions_side_chat_origin_insert_check` BEFORE INSERT ON `sessions` FOR EACH ROW
WHEN (CASE WHEN (((NEW.parent_session_id IS NULL AND NEW.side_chat_origin IS NULL AND NEW.anchor_cutoff_id IS NULL AND NEW.anchor_message_id IS NULL AND NEW.anchor_quote IS NULL AND NEW.anchor_quote_preview IS NULL AND NEW.anchor_start_offset IS NULL AND NEW.anchor_end_offset IS NULL) OR (NEW.parent_session_id IS NOT NULL AND NEW.parent_session_id <> NEW.id AND NEW.side_chat_origin = 'selection' AND NEW.anchor_cutoff_id IS NOT NULL AND NEW.anchor_message_id IS NOT NULL AND NEW.anchor_quote IS NOT NULL AND NEW.anchor_quote_preview IS NOT NULL AND NEW.anchor_start_offset IS NOT NULL AND NEW.anchor_end_offset IS NOT NULL AND NEW.anchor_start_offset >= 0 AND NEW.anchor_end_offset > NEW.anchor_start_offset) OR (NEW.parent_session_id IS NOT NULL AND NEW.parent_session_id <> NEW.id AND NEW.side_chat_origin = 'btw' AND NEW.anchor_cutoff_id IS NOT NULL AND NEW.anchor_message_id IS NULL AND NEW.anchor_quote IS NULL AND NEW.anchor_quote_preview IS NULL AND NEW.anchor_start_offset IS NULL AND NEW.anchor_end_offset IS NULL))) THEN 1 ELSE 0 END) = 0
BEGIN
	SELECT RAISE(ABORT, 'CHECK constraint failed: sessions_side_chat_origin_check');
END;
--> statement-breakpoint
CREATE TRIGGER `sessions_side_chat_origin_update_check` BEFORE UPDATE ON `sessions` FOR EACH ROW
WHEN (CASE WHEN (((NEW.parent_session_id IS NULL AND NEW.side_chat_origin IS NULL AND NEW.anchor_cutoff_id IS NULL AND NEW.anchor_message_id IS NULL AND NEW.anchor_quote IS NULL AND NEW.anchor_quote_preview IS NULL AND NEW.anchor_start_offset IS NULL AND NEW.anchor_end_offset IS NULL) OR (NEW.parent_session_id IS NOT NULL AND NEW.parent_session_id <> NEW.id AND NEW.side_chat_origin = 'selection' AND NEW.anchor_cutoff_id IS NOT NULL AND NEW.anchor_message_id IS NOT NULL AND NEW.anchor_quote IS NOT NULL AND NEW.anchor_quote_preview IS NOT NULL AND NEW.anchor_start_offset IS NOT NULL AND NEW.anchor_end_offset IS NOT NULL AND NEW.anchor_start_offset >= 0 AND NEW.anchor_end_offset > NEW.anchor_start_offset) OR (NEW.parent_session_id IS NOT NULL AND NEW.parent_session_id <> NEW.id AND NEW.side_chat_origin = 'btw' AND NEW.anchor_cutoff_id IS NOT NULL AND NEW.anchor_message_id IS NULL AND NEW.anchor_quote IS NULL AND NEW.anchor_quote_preview IS NULL AND NEW.anchor_start_offset IS NULL AND NEW.anchor_end_offset IS NULL))) THEN 1 ELSE 0 END) = 0
BEGIN
	SELECT RAISE(ABORT, 'CHECK constraint failed: sessions_side_chat_origin_check');
END;
--> statement-breakpoint
CREATE TRIGGER user_result_delivery_receipt
AFTER UPDATE OF status,dispatch_phase,native_turn_id,failure_kind,native_effects_state,native_effects_reason ON agent_runs
WHEN NEW.run_purpose='ordinary' AND NEW.fork_source_run_id IS NULL
 AND NEW.role_id='lead' AND NEW.role_persistence='persistent'
 AND EXISTS(SELECT 1 FROM result_deliveries WHERE delivery_run_id=NEW.id AND lead_delivery_state IN ('claimed','unknown'))
BEGIN
  UPDATE result_deliveries SET lead_delivery_state=CASE
    WHEN NEW.status IN ('failed','interrupted') AND coalesce(NEW.failure_kind,'')<>'unknown_delivery' AND NEW.native_turn_id IS NULL AND NEW.native_outcome IS NULL
      AND NEW.dispatch_phase IN ('not_sent','rejected') AND (NEW.native_effects_state='not_dispatched'
      OR (NEW.native_effects_state='settled' AND NEW.native_effects_reason IN ('workflow_input_withheld','native_turn_not_started')))
      THEN lead_delivery_state
    WHEN NEW.dispatch_phase='accepted' OR (NEW.dispatch_phase='ended' AND NEW.native_turn_id IS NOT NULL)
      THEN 'accepted'
    WHEN NEW.dispatch_phase IN ('possibly_sent','ended') OR NEW.failure_kind IN ('unknown_delivery','user_stopped')
      OR NEW.native_effects_state='unknown' OR NEW.status='completed' THEN 'unknown'
    ELSE lead_delivery_state END
  WHERE delivery_run_id=NEW.id AND session_id=NEW.session_id AND lead_delivery_state IN ('claimed','unknown');
  UPDATE result_deliveries SET lead_delivery_state=CASE WHEN revoked_at IS NULL THEN 'pending' ELSE 'superseded' END,delivery_run_id=NULL,delivery_intent_revision=NULL
  WHERE delivery_run_id=NEW.id AND (lead_delivery_state='claimed' OR
      (lead_delivery_state='unknown' AND (NEW.dispatch_phase='rejected' OR NEW.native_effects_reason='native_turn_not_started'
       OR (NEW.dispatch_phase='not_sent' AND NEW.native_effects_state='not_dispatched'
           AND NEW.native_effects_reason='stopped_before_native_dispatch'))))
    AND NEW.status IN ('failed','interrupted') AND coalesce(NEW.failure_kind,'')<>'unknown_delivery'
    AND NEW.native_turn_id IS NULL AND NEW.native_outcome IS NULL AND NEW.dispatch_phase IN ('not_sent','rejected')
    AND (NEW.native_effects_state='not_dispatched' OR (NEW.native_effects_state='settled'
      AND NEW.native_effects_reason IN ('workflow_input_withheld','native_turn_not_started')));
END;
--> statement-breakpoint
INSERT INTO app_locale_settings (id, preference, revision, updated_at) VALUES
	(1, 'system', 0, '1970-01-01T00:00:00.000Z');
--> statement-breakpoint
INSERT INTO app_setup_state (id, completed_at) VALUES
	(1, NULL);
--> statement-breakpoint
INSERT INTO app_update_settings (id, auto_check, revision, release_version, release_published_at, release_url, checked_at, retry_at) VALUES
	(1, 1, 0, NULL, NULL, NULL, NULL, NULL);
--> statement-breakpoint
INSERT INTO appearance_settings (id, theme, window_material, material_opacity, revision, updated_at, text_size, conversation_width) VALUES
	(1, 'system', 'system', 85, 0, CURRENT_TIMESTAMP, 'default', 'standard');
--> statement-breakpoint
INSERT INTO native_presence_metadata (id, opening_ordinal, attention_total, initialized) VALUES
	(1, 0, 0, 0);
--> statement-breakpoint
INSERT INTO search_backfill_state (source_kind, cursor_key, completed, updated_at) VALUES
	('session', '', 0, '1970-01-01T00:00:00.000Z'),
	('worktree', '', 0, '1970-01-01T00:00:00.000Z'),
	('message', '', 0, '1970-01-01T00:00:00.000Z'),
	('comment', '', 0, '1970-01-01T00:00:00.000Z'),
	('plan', '', 0, '1970-01-01T00:00:00.000Z'),
	('review_finding', '', 0, '1970-01-01T00:00:00.000Z');
--> statement-breakpoint
INSERT INTO session_catalog_revisions (id, revision) VALUES
	(1, 0);
