CREATE TABLE `managed_worktree_roots` (
	`root_key` text PRIMARY KEY NOT NULL,
	`raw_path` text NOT NULL,
	`canonical_path` text NOT NULL,
	`layout_family` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `layout_version` text;--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `managed_root` text;--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `checkout_top_level` text;--> statement-breakpoint
CREATE UNIQUE INDEX `session_worktrees_live_checkout_top_level_unique` ON `session_worktrees` (`checkout_top_level`) WHERE "session_worktrees"."checkout_top_level" IS NOT NULL AND "session_worktrees"."status" <> 'removed';