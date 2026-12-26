CREATE TABLE `worktree_promotion_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`trigger_run_id` text NOT NULL,
	`expected_workspace_generation` integer NOT NULL,
	`branch_slug` text NOT NULL,
	`resolved_branch_name` text,
	`base_ref` text,
	`requested_dirty_mode` text NOT NULL,
	`dirty_mode` text NOT NULL,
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
	CONSTRAINT "worktree_promotions_requested_mode_check" CHECK(requested_dirty_mode IN ('auto','clean','copy')),
	CONSTRAINT "worktree_promotions_mode_check" CHECK(dirty_mode IN ('clean','copy')),
	CONSTRAINT "worktree_promotions_status_check" CHECK(status IN ('pending_cutover','promoting','promoted','continued','cancelled','failed'))
);
--> statement-breakpoint
CREATE INDEX `worktree_promotions_session_status_idx` ON `worktree_promotion_operations` (`session_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `worktree_promotions_trigger_unique` ON `worktree_promotion_operations` (`trigger_run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `worktree_promotions_active_unique` ON `worktree_promotion_operations` (`session_id`) WHERE "worktree_promotion_operations"."status" IN ('pending_cutover','promoting','promoted');