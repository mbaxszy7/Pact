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
	CONSTRAINT "session_control_actions_kind_check" CHECK(kind IN ('create_session', 'send_session_message', 'organize_session', 'enter_worktree')),
	CONSTRAINT "session_control_actions_status_check" CHECK(status IN ('completed', 'queued_paused', 'failed')),
	CONSTRAINT "session_control_actions_summary_bytes_check" CHECK(length(CAST(summary_json AS BLOB)) <= 16384),
	CONSTRAINT "session_control_actions_hop_depth_check" CHECK(hop_depth >= 0 AND hop_depth <= 2)
);
--> statement-breakpoint
INSERT INTO `__new_session_control_actions`("id", "source_session_id", "source_run_id", "source_message_id", "native_call_id", "kind", "status", "target_project_id", "target_session_id", "target_session_title", "cross_project", "summary_json", "hop_depth", "delivered_message_id", "reply_to_caller", "reply_delivered_at", "created_at") SELECT "id", "source_session_id", "source_run_id", "source_message_id", "native_call_id", "kind", "status", "target_project_id", "target_session_id", "target_session_title", "cross_project", "summary_json", "hop_depth", "delivered_message_id", "reply_to_caller", "reply_delivered_at", "created_at" FROM `session_control_actions`;--> statement-breakpoint
DROP TABLE `session_control_actions`;--> statement-breakpoint
ALTER TABLE `__new_session_control_actions` RENAME TO `session_control_actions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `session_control_actions_run_call_unique` ON `session_control_actions` (`source_run_id`,`native_call_id`) WHERE "session_control_actions"."source_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `session_control_actions_source_target_created_idx` ON `session_control_actions` (`source_session_id`,`target_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_control_actions_source_session_created_idx` ON `session_control_actions` (`source_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_control_actions_target_source_created_idx` ON `session_control_actions` (`target_session_id`,`source_session_id`,`created_at`) WHERE "session_control_actions"."target_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `session_control_actions_pending_reply_idx` ON `session_control_actions` (`target_session_id`,`reply_to_caller`) WHERE "session_control_actions"."reply_to_caller" = 1 AND "session_control_actions"."reply_delivered_at" IS NULL AND "session_control_actions"."target_session_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `workspace_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `workspace_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `session_checkpoints` ADD `workspace_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `session_checkpoints_generation_idx` ON `session_checkpoints` (`session_id`,`workspace_generation`,`sequence`);--> statement-breakpoint
ALTER TABLE `workspace_change_sets` ADD `workspace_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `workspace_change_sets_recording_session_idx` ON `workspace_change_sets` (`session_id`) WHERE "workspace_change_sets"."state" = 'recording';--> statement-breakpoint
CREATE INDEX `workspace_change_sets_generation_idx` ON `workspace_change_sets` (`session_id`,`workspace_generation`,`created_at`) WHERE "workspace_change_sets"."state" != 'undone' AND "workspace_change_sets"."file_count" > 0;--> statement-breakpoint
CREATE INDEX `workspace_write_leases_session_idx` ON `workspace_write_leases` (`session_id`);