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
ALTER TABLE `default_session_settings` ADD `pinned_skills_json` text DEFAULT '[]' NOT NULL CHECK(octet_length(pinned_skills_json) <= 4096);--> statement-breakpoint
ALTER TABLE `project_session_defaults` ADD `pinned_skills_json` text DEFAULT '[]' NOT NULL CHECK(octet_length(pinned_skills_json) <= 4096);--> statement-breakpoint
ALTER TABLE `session_settings_revisions` ADD `pinned_skills_json` text DEFAULT '[]' NOT NULL CHECK(octet_length(pinned_skills_json) <= 4096);--> statement-breakpoint
ALTER TABLE `default_roles` ADD `pinned_skills_json` text DEFAULT '[]' NOT NULL CHECK(octet_length(pinned_skills_json) <= 4096);--> statement-breakpoint
ALTER TABLE `project_default_roles` ADD `pinned_skills_json` text DEFAULT '[]' NOT NULL CHECK(octet_length(pinned_skills_json) <= 4096);--> statement-breakpoint
ALTER TABLE `session_roles` ADD `pinned_skills_json` text DEFAULT '[]' NOT NULL CHECK(octet_length(pinned_skills_json) <= 4096);
