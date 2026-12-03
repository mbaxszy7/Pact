CREATE TABLE `session_worktrees` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`canonical_path` text NOT NULL,
	`branch_name` text NOT NULL,
	`base_ref` text NOT NULL,
	`base_commit_oid` text,
	`status` text DEFAULT 'creating' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`removed_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "session_worktrees_status_check" CHECK(status IN ('creating', 'active', 'preserved', 'missing', 'removing', 'removed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_worktrees_canonical_path_live_unique` ON `session_worktrees` (`canonical_path`) WHERE "session_worktrees"."status" <> 'removed';--> statement-breakpoint
CREATE INDEX `session_worktrees_project_status_idx` ON `session_worktrees` (`project_id`,`status`,`updated_at`,`id`);--> statement-breakpoint
ALTER TABLE `sessions` ADD `worktree_id` text REFERENCES session_worktrees(id) ON DELETE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_active_worktree_unique` ON `sessions` (`worktree_id`) WHERE "sessions"."worktree_id" IS NOT NULL AND "sessions"."parent_session_id" IS NULL AND "sessions"."archived_at" IS NULL AND "sessions"."status" <> 'archived';