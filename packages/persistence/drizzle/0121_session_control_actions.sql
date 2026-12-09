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
	`created_at` text NOT NULL,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "session_control_actions_kind_check" CHECK(kind IN ('create_session', 'send_session_message', 'organize_session')),
	CONSTRAINT "session_control_actions_status_check" CHECK(status IN ('completed', 'queued_paused', 'failed')),
	CONSTRAINT "session_control_actions_summary_bytes_check" CHECK(length(CAST(summary_json AS BLOB)) <= 16384),
	CONSTRAINT "session_control_actions_hop_depth_check" CHECK(hop_depth >= 0 AND hop_depth <= 2)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_control_actions_run_call_unique` ON `session_control_actions` (`source_run_id`,`native_call_id`) WHERE "session_control_actions"."source_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `session_control_actions_source_target_created_idx` ON `session_control_actions` (`source_session_id`,`target_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_control_actions_source_session_created_idx` ON `session_control_actions` (`source_session_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `origin_cross_session_json` text;--> statement-breakpoint
CREATE TRIGGER `conversation_messages_origin_mutex_insert_check` BEFORE INSERT ON `conversation_messages` FOR EACH ROW
WHEN NEW.`origin_side_chat_json` IS NOT NULL AND NEW.`origin_cross_session_json` IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'CHECK constraint failed: conversation_messages_origin_mutex');
END;--> statement-breakpoint
CREATE TRIGGER `conversation_messages_origin_mutex_update_check` BEFORE UPDATE ON `conversation_messages` FOR EACH ROW
WHEN NEW.`origin_side_chat_json` IS NOT NULL AND NEW.`origin_cross_session_json` IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'CHECK constraint failed: conversation_messages_origin_mutex');
END;
