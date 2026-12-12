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
ALTER TABLE `session_worktrees` ADD `last_main_delivery_at` text;--> statement-breakpoint
CREATE INDEX `workspace_change_sets_root_finalized_idx` ON `workspace_change_sets` (`root`,`finalized_at`) WHERE "workspace_change_sets"."state" != 'undone' AND "workspace_change_sets"."file_count" > 0 AND "workspace_change_sets"."finalized_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `workspace_change_sets_session_active_created_idx` ON `workspace_change_sets` (`session_id`,`created_at`) WHERE "workspace_change_sets"."state" != 'undone' AND "workspace_change_sets"."file_count" > 0;--> statement-breakpoint
CREATE INDEX `workspace_file_changes_changeset_previous_path_idx` ON `workspace_file_changes` (`change_set_id`,`previous_path`) WHERE "workspace_file_changes"."previous_path" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_root_completed_idx` ON `workspace_restore_ops` (`root`,`updated_at`) WHERE "workspace_restore_ops"."status" = 'completed';