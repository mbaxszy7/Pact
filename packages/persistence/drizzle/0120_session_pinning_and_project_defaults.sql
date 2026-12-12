CREATE TABLE `project_session_defaults` (
	`project_id` text PRIMARY KEY NOT NULL,
	`lead_agent_id` text NOT NULL,
	`lead_model` text,
	`lead_effort` text,
	`lead_speed` text DEFAULT 'native' NOT NULL,
	`lead_capability` text DEFAULT 'write' NOT NULL,
	`permission_mode` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_session_defaults_lead_agent_check" CHECK(lead_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "project_session_defaults_lead_speed_check" CHECK(lead_speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "project_session_defaults_lead_capability_check" CHECK(lead_capability IN ('read_only', 'write')),
	CONSTRAINT "project_session_defaults_permission_mode_check" CHECK(permission_mode IS NULL OR permission_mode IN ('native', 'ask', 'auto', 'full'))
);
--> statement-breakpoint
CREATE TABLE `project_default_roles` (
	`project_id` text NOT NULL,
	`id` text NOT NULL,
	`slug` text NOT NULL,
	`is_builtin` integer DEFAULT 0 NOT NULL,
	`display_name` text NOT NULL,
	`specialty` text NOT NULL,
	`capability` text NOT NULL,
	`write_scope_json` text,
	`agent_id` text NOT NULL,
	`model` text,
	`effort` text,
	`speed` text DEFAULT 'native' NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`project_id`, `id`),
	FOREIGN KEY (`project_id`) REFERENCES `project_session_defaults`(`project_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_default_roles_is_builtin_check" CHECK(is_builtin IN (0, 1)),
	CONSTRAINT "project_default_roles_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "project_default_roles_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "project_default_roles_speed_check" CHECK(speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "project_default_roles_builtin_advisor_check" CHECK((is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only') OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_default_roles_project_slug_unique` ON `project_default_roles` (`project_id`,`slug`);--> statement-breakpoint
CREATE INDEX `project_default_roles_project_position_idx` ON `project_default_roles` (`project_id`,`position`,`id`);--> statement-breakpoint
CREATE TRIGGER `project_default_roles_protect_builtin_delete`
BEFORE DELETE ON `project_default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND EXISTS (SELECT 1 FROM `project_session_defaults` WHERE `project_id` = OLD.`project_id`)
BEGIN
	SELECT RAISE(ABORT, 'cannot delete built-in advisor role');
END;--> statement-breakpoint
CREATE TRIGGER `project_default_roles_protect_builtin_update`
BEFORE UPDATE ON `project_default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND (
	NEW.`is_builtin` <> 1
	OR NEW.`id` <> 'builtin:advisor'
	OR NEW.`project_id` <> OLD.`project_id`
	OR NEW.`slug` <> 'advisor'
	OR NEW.`capability` <> 'read_only'
)
BEGIN
	SELECT RAISE(ABORT, 'cannot mutate protected built-in advisor fields');
END;--> statement-breakpoint
ALTER TABLE `sessions` ADD `pinned_at` text;--> statement-breakpoint
CREATE INDEX `sessions_project_pinned_idx` ON `sessions` (`project_id`,`pinned_at`,`id`) WHERE "sessions"."pinned_at" IS NOT NULL AND "sessions"."parent_session_id" IS NULL AND "sessions"."status" <> 'archived';