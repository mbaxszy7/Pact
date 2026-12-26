PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_session_control_actions` (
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
INSERT INTO `__new_session_control_actions`("id", "source_session_id", "source_run_id", "source_message_id", "native_call_id", "kind", "status", "target_project_id", "target_session_id", "target_session_title", "cross_project", "summary_json", "hop_depth", "delivered_message_id", "reply_to_caller", "reply_delivered_at", "created_at") SELECT "id", "source_session_id", "source_run_id", "source_message_id", "native_call_id", "kind", "status", "target_project_id", "target_session_id", "target_session_title", "cross_project", "summary_json", "hop_depth", "delivered_message_id", "reply_to_caller", "reply_delivered_at", "created_at" FROM `session_control_actions`;--> statement-breakpoint
DROP TABLE `session_control_actions`;--> statement-breakpoint
ALTER TABLE `__new_session_control_actions` RENAME TO `session_control_actions`;--> statement-breakpoint
CREATE UNIQUE INDEX `session_control_actions_run_call_unique` ON `session_control_actions` (`source_run_id`,`native_call_id`) WHERE "session_control_actions"."source_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `session_control_actions_source_target_created_idx` ON `session_control_actions` (`source_session_id`,`target_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_control_actions_source_session_created_idx` ON `session_control_actions` (`source_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_control_actions_target_source_created_idx` ON `session_control_actions` (`target_session_id`,`source_session_id`,`created_at`) WHERE "session_control_actions"."target_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `session_control_actions_pending_reply_idx` ON `session_control_actions` (`target_session_id`,`reply_to_caller`) WHERE "session_control_actions"."reply_to_caller" = 1 AND "session_control_actions"."reply_delivered_at" IS NULL AND "session_control_actions"."target_session_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `__new_worktree_promotion_operations` (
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
INSERT INTO `__new_worktree_promotion_operations`("id", "session_id", "trigger_run_id", "expected_workspace_generation", "operation_kind", "source_worktree_id", "exit_action", "discard_changes", "branch_slug", "resolved_branch_name", "base_ref", "requested_dirty_mode", "dirty_mode", "expected_main_head_oid", "inspection_fingerprint", "summary", "native_call_id", "status", "continuation_run_id", "failure_message", "created_at", "updated_at") SELECT "id", "session_id", "trigger_run_id", "expected_workspace_generation", 'enter', NULL, NULL, 0, "branch_slug", "resolved_branch_name", "base_ref", "requested_dirty_mode", "dirty_mode", "expected_main_head_oid", "inspection_fingerprint", "summary", "native_call_id", "status", "continuation_run_id", "failure_message", "created_at", "updated_at" FROM `worktree_promotion_operations`;--> statement-breakpoint
DROP TABLE `worktree_promotion_operations`;--> statement-breakpoint
ALTER TABLE `__new_worktree_promotion_operations` RENAME TO `worktree_promotion_operations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `worktree_promotions_session_status_idx` ON `worktree_promotion_operations` (`session_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `worktree_promotions_trigger_unique` ON `worktree_promotion_operations` (`trigger_run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `worktree_promotions_active_unique` ON `worktree_promotion_operations` (`session_id`) WHERE "worktree_promotion_operations"."status" IN ('pending_cutover','promoting','promoted');--> statement-breakpoint
CREATE INDEX `sessions_worktree_references_idx` ON `sessions` (`worktree_id`) WHERE "sessions"."worktree_id" IS NOT NULL;
