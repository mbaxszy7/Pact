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
ALTER TABLE `agent_runs` ADD `input_tokens` integer;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `output_tokens` integer;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `cache_read_tokens` integer;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `cache_write_tokens` integer;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `context_used_tokens` integer;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `context_window_tokens` integer;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `duration_ms` integer;--> statement-breakpoint
ALTER TABLE `default_session_settings` ADD `permission_mode` text CHECK(permission_mode IS NULL OR permission_mode IN ('native', 'ask', 'auto', 'full'));