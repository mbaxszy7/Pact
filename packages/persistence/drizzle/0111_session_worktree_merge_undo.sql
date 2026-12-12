ALTER TABLE `session_worktrees` ADD `pre_merge_base_oid` text;--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `merged_commit_oid` text;--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `merged_worktree_head_oid` text;--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `merged_at` text;--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `previous_merge_json` text;--> statement-breakpoint
ALTER TABLE `session_worktrees` ADD `pending_delivery_json` text;