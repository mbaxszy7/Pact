DROP TRIGGER IF EXISTS `default_session_settings_pair_insert_check`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `default_session_settings_pair_update_check`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `session_settings_revisions_pair_insert_check`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `session_settings_revisions_pair_update_check`;--> statement-breakpoint
CREATE TABLE `default_roles` (
	`id` text PRIMARY KEY NOT NULL,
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
	CONSTRAINT "default_roles_is_builtin_check" CHECK(is_builtin IN (0, 1)),
	CONSTRAINT "default_roles_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "default_roles_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "default_roles_speed_check" CHECK(speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "default_roles_builtin_advisor_check" CHECK((is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only') OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `default_roles_slug_unique` ON `default_roles` (`slug`);--> statement-breakpoint
CREATE INDEX `default_roles_position_idx` ON `default_roles` (`position`,`id`);--> statement-breakpoint
INSERT INTO `default_roles` (
	`id`, `slug`, `is_builtin`, `display_name`, `specialty`, `capability`, `write_scope_json`,
	`agent_id`, `model`, `effort`, `speed`, `instructions`, `position`, `created_at`, `updated_at`
)
SELECT
	'builtin:advisor',
	'advisor',
	1,
	'Chief Advisor',
	'Architecture, plan & code review, trade-off analysis',
	'read_only',
	NULL,
	`secondary_agent_id`,
	CASE `secondary_agent_id`
		WHEN 'claude' THEN `claude_model`
		WHEN 'codex' THEN `codex_model`
		ELSE `agy_model`
	END,
	CASE `secondary_agent_id`
		WHEN 'claude' THEN `claude_effort`
		WHEN 'codex' THEN `codex_effort`
		ELSE `agy_effort`
	END,
	coalesce(
		CASE `secondary_agent_id`
			WHEN 'claude' THEN `claude_speed`
			WHEN 'codex' THEN `codex_speed`
			ELSE `agy_speed`
		END,
		'native'
	),
	'',
	0,
	`updated_at`,
	`updated_at`
FROM `default_session_settings`
WHERE `id` = 1;--> statement-breakpoint
CREATE TRIGGER `default_roles_protect_builtin_delete`
BEFORE DELETE ON `default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1
BEGIN
	SELECT RAISE(ABORT, 'cannot delete built-in advisor role');
END;--> statement-breakpoint
CREATE TRIGGER `default_roles_protect_builtin_update`
BEFORE UPDATE ON `default_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND (
	NEW.`is_builtin` <> 1
	OR NEW.`id` <> 'builtin:advisor'
	OR NEW.`slug` <> 'advisor'
	OR NEW.`capability` <> 'read_only'
)
BEGIN
	SELECT RAISE(ABORT, 'cannot mutate protected built-in advisor fields');
END;--> statement-breakpoint
CREATE TABLE `session_roles` (
	`id` text NOT NULL,
	`session_id` text NOT NULL,
	`slug` text NOT NULL,
	`is_builtin` integer DEFAULT 0 NOT NULL,
	`definition_revision` integer DEFAULT 1 NOT NULL,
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
	`retired_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "session_roles_is_builtin_check" CHECK(is_builtin IN (0, 1)),
	CONSTRAINT "session_roles_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "session_roles_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "session_roles_speed_check" CHECK(speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "session_roles_builtin_advisor_check" CHECK((is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only' AND retired_at IS NULL) OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_roles_active_slug_unique` ON `session_roles` (`session_id`,`slug`) WHERE "session_roles"."retired_at" IS NULL;--> statement-breakpoint
CREATE INDEX `session_roles_active_position_idx` ON `session_roles` (`session_id`,`position`,`id`) WHERE "session_roles"."retired_at" IS NULL;--> statement-breakpoint
INSERT INTO `session_roles` (
	`id`, `session_id`, `slug`, `is_builtin`, `definition_revision`,
	`display_name`, `specialty`, `capability`, `write_scope_json`,
	`agent_id`, `model`, `effort`, `speed`, `instructions`, `position`,
	`retired_at`, `created_at`, `updated_at`
)
SELECT
	'builtin:advisor',
	s.`id`,
	'advisor',
	1,
	1,
	'Chief Advisor',
	'Architecture, plan & code review, trade-off analysis',
	'read_only',
	NULL,
	coalesce(r.`secondary_agent_id`, 'claude'),
	CASE coalesce(r.`secondary_agent_id`, 'claude')
		WHEN 'claude' THEN r.`claude_model`
		WHEN 'codex' THEN r.`codex_model`
		ELSE r.`agy_model`
	END,
	CASE coalesce(r.`secondary_agent_id`, 'claude')
		WHEN 'claude' THEN r.`claude_effort`
		WHEN 'codex' THEN r.`codex_effort`
		ELSE r.`agy_effort`
	END,
	coalesce(
		CASE coalesce(r.`secondary_agent_id`, 'claude')
			WHEN 'claude' THEN r.`claude_speed`
			WHEN 'codex' THEN r.`codex_speed`
			ELSE r.`agy_speed`
		END,
		'native'
	),
	'',
	0,
	NULL,
	s.`created_at`,
	s.`updated_at`
FROM `sessions` AS s
LEFT JOIN `session_settings_revisions` AS r
	ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`;--> statement-breakpoint
CREATE TRIGGER `session_roles_protect_builtin_delete`
BEFORE DELETE ON `session_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND EXISTS (SELECT 1 FROM `sessions` WHERE `id` = OLD.`session_id`)
BEGIN
	SELECT RAISE(ABORT, 'cannot delete built-in advisor role');
END;--> statement-breakpoint
CREATE TRIGGER `session_roles_protect_builtin_update`
BEFORE UPDATE ON `session_roles`
FOR EACH ROW
WHEN OLD.`is_builtin` = 1 AND (
	NEW.`is_builtin` <> 1
	OR NEW.`id` <> 'builtin:advisor'
	OR NEW.`session_id` <> OLD.`session_id`
	OR NEW.`slug` <> 'advisor'
	OR NEW.`capability` <> 'read_only'
	OR NEW.`retired_at` IS NOT NULL
)
BEGIN
	SELECT RAISE(ABORT, 'cannot mutate protected built-in advisor fields');
END;--> statement-breakpoint
CREATE TABLE `__new_default_session_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`lead_agent_id` text NOT NULL,
	`lead_model` text,
	`lead_effort` text,
	`lead_speed` text DEFAULT 'native' NOT NULL,
	`running_message_policy` text DEFAULT 'next_round' NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "default_session_settings_lead_agent_check" CHECK(lead_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "default_session_settings_lead_speed_check" CHECK(lead_speed IN ('native', 'standard', 'fast'))
);
--> statement-breakpoint
INSERT INTO `__new_default_session_settings` (
	`id`, `lead_agent_id`, `lead_model`, `lead_effort`, `lead_speed`, `running_message_policy`, `updated_at`
)
SELECT
	`id`,
	`primary_agent_id`,
	CASE `primary_agent_id`
		WHEN 'claude' THEN `claude_model`
		WHEN 'codex' THEN `codex_model`
		ELSE `agy_model`
	END,
	CASE `primary_agent_id`
		WHEN 'claude' THEN `claude_effort`
		WHEN 'codex' THEN `codex_effort`
		ELSE `agy_effort`
	END,
	coalesce(
		CASE `primary_agent_id`
			WHEN 'claude' THEN `claude_speed`
			WHEN 'codex' THEN `codex_speed`
			ELSE `agy_speed`
		END,
		'native'
	),
	`running_message_policy`,
	`updated_at`
FROM `default_session_settings`;--> statement-breakpoint
DROP TABLE `default_session_settings`;--> statement-breakpoint
ALTER TABLE `__new_default_session_settings` RENAME TO `default_session_settings`;--> statement-breakpoint
CREATE TABLE `__new_session_settings_revisions` (
	`session_id` text NOT NULL,
	`revision` integer NOT NULL,
	`lead_agent_id` text NOT NULL,
	`lead_model` text,
	`lead_effort` text,
	`lead_speed` text DEFAULT 'native' NOT NULL,
	`lead_permission_mode` text DEFAULT 'ask' NOT NULL,
	`running_message_policy` text DEFAULT 'next_round' NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `revision`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "session_settings_revisions_lead_agent_check" CHECK(lead_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "session_settings_revisions_lead_speed_check" CHECK(lead_speed IN ('native', 'standard', 'fast')),
	CONSTRAINT "session_settings_revisions_lead_perm_check" CHECK(lead_permission_mode IN ('native', 'ask', 'auto', 'full'))
);
--> statement-breakpoint
INSERT INTO `__new_session_settings_revisions` (
	`session_id`, `revision`, `lead_agent_id`, `lead_model`, `lead_effort`, `lead_speed`, `lead_permission_mode`, `running_message_policy`, `created_at`
)
SELECT
	`session_id`,
	`revision`,
	`primary_agent_id`,
	CASE `primary_agent_id`
		WHEN 'claude' THEN `claude_model`
		WHEN 'codex' THEN `codex_model`
		ELSE `agy_model`
	END,
	CASE `primary_agent_id`
		WHEN 'claude' THEN `claude_effort`
		WHEN 'codex' THEN `codex_effort`
		ELSE `agy_effort`
	END,
	coalesce(
		CASE `primary_agent_id`
			WHEN 'claude' THEN `claude_speed`
			WHEN 'codex' THEN `codex_speed`
			ELSE `agy_speed`
		END,
		'native'
	),
	coalesce(
		CASE `primary_agent_id`
			WHEN 'claude' THEN `claude_permission_mode`
			WHEN 'codex' THEN `codex_permission_mode`
			ELSE `agy_permission_mode`
		END,
		'ask'
	),
	`running_message_policy`,
	`created_at`
FROM `session_settings_revisions`;--> statement-breakpoint
DROP TABLE `session_settings_revisions`;--> statement-breakpoint
ALTER TABLE `__new_session_settings_revisions` RENAME TO `session_settings_revisions`;--> statement-breakpoint
ALTER TABLE `sessions` ADD `auto_approve_read_only_delegations` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `auto_approve_write_grants_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `delegation_limit_disabled` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE `role_delegations` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`root_user_message_id` text NOT NULL,
	`parent_run_id` text NOT NULL,
	`native_call_id` text NOT NULL,
	`turn_sequence_ordinal` integer NOT NULL,
	`target_role_id` text NOT NULL,
	`target_role_slug` text NOT NULL,
	`target_role_display_name` text NOT NULL,
	`target_role_revision` integer NOT NULL,
	`target_agent_id` text NOT NULL,
	`capability` text NOT NULL,
	`turn_write_access` text NOT NULL,
	`role_persistence` text NOT NULL,
	`goal` text NOT NULL,
	`done_criteria` text NOT NULL,
	`context_refs_json` text DEFAULT '[]' NOT NULL,
	`suggested_paths_json` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`approval_kind` text,
	`specialist_run_id` text,
	`resume_lead_run_id` text,
	`resume_claimed_at` text,
	`result_summary` text,
	`decline_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`specialist_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resume_lead_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "role_delegations_agent_check" CHECK(target_agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "role_delegations_capability_check" CHECK(capability IN ('read_only', 'write')),
	CONSTRAINT "role_delegations_write_access_check" CHECK(turn_write_access IN ('read_only', 'write')),
	CONSTRAINT "role_delegations_persistence_check" CHECK(role_persistence IN ('persistent', 'ephemeral_cold')),
	CONSTRAINT "role_delegations_status_check" CHECK(status IN ('queued_on_turn', 'awaiting_approval', 'approved', 'running', 'completed', 'declined', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `role_delegations_parent_call_unique` ON `role_delegations` (`parent_run_id`,`native_call_id`);--> statement-breakpoint
CREATE INDEX `role_delegations_session_status_created_idx` ON `role_delegations` (`session_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `role_delegations_session_root_ordinal_idx` ON `role_delegations` (`session_id`,`root_user_message_id`,`turn_sequence_ordinal`);--> statement-breakpoint
CREATE INDEX `role_delegations_specialist_run_idx` ON `role_delegations` (`specialist_run_id`) WHERE "role_delegations"."specialist_run_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `__new_native_agent_contexts` (
	`session_id` text NOT NULL,
	`role_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`native_session_id` text,
	`binding_generation` integer DEFAULT 1 NOT NULL,
	`executor_id` text,
	`continuation_state` text DEFAULT 'recovery_required' NOT NULL,
	`recovery_reason` text,
	`recovery_action` text,
	`permission_requests_json` text,
	`state` text NOT NULL,
	`last_run_id` text,
	`recovery_failure_kind` text,
	`recovery_failure_message` text,
	`rebuild_message_count` integer,
	`rebuilt_through_sequence` integer,
	`fork_through_sequence` integer,
	`delivered_cutoff_ids_json` text,
	`workspace_sync_journal_seq` integer DEFAULT -1 NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `role_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_native_agent_contexts` (
	`session_id`, `role_id`, `agent_id`, `native_session_id`, `binding_generation`, `executor_id`,
	`continuation_state`, `recovery_reason`, `recovery_action`, `permission_requests_json`,
	`state`, `last_run_id`, `recovery_failure_kind`, `recovery_failure_message`,
	`rebuild_message_count`, `rebuilt_through_sequence`, `fork_through_sequence`,
	`delivered_cutoff_ids_json`, `workspace_sync_journal_seq`, `updated_at`
)
SELECT
	c.`session_id`,
	CASE
		WHEN r.`lead_agent_id` IS NOT NULL AND c.`agent_id` = r.`lead_agent_id` THEN 'lead'
		ELSE 'legacy:' || c.`agent_id`
	END,
	c.`agent_id`, c.`native_session_id`, c.`binding_generation`, c.`executor_id`,
	c.`continuation_state`, c.`recovery_reason`, c.`recovery_action`, c.`permission_requests_json`,
	c.`state`, c.`last_run_id`, c.`recovery_failure_kind`, c.`recovery_failure_message`,
	c.`rebuild_message_count`, c.`rebuilt_through_sequence`, c.`fork_through_sequence`,
	c.`delivered_cutoff_ids_json`, c.`workspace_sync_journal_seq`, c.`updated_at`
FROM `native_agent_contexts` AS c
INNER JOIN `sessions` AS s ON s.`id` = c.`session_id`
LEFT JOIN `session_settings_revisions` AS r
	ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`;--> statement-breakpoint
DROP TABLE `native_agent_contexts`;--> statement-breakpoint
ALTER TABLE `__new_native_agent_contexts` RENAME TO `native_agent_contexts`;--> statement-breakpoint
CREATE INDEX `native_contexts_pending_permission_idx` ON `native_agent_contexts` (`session_id`,`role_id`) WHERE "native_agent_contexts"."permission_requests_json" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `native_contexts_quit_unsettled_idx` ON `native_agent_contexts` (`session_id`) WHERE "native_agent_contexts"."continuation_state" IN ('responding', 'waiting_user');--> statement-breakpoint
CREATE INDEX `native_contexts_recovery_idx` ON `native_agent_contexts` (`session_id`) WHERE "native_agent_contexts"."continuation_state" IN ('responding','waiting_user','checking','rebuilding');--> statement-breakpoint
CREATE INDEX `native_contexts_session_agent_idx` ON `native_agent_contexts` (`session_id`,`agent_id`);--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `role_id` text DEFAULT 'lead' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `role_slug` text;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `role_display_name` text;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `role_capability` text;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `role_persistence` text DEFAULT 'persistent' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `turn_write_access` text DEFAULT 'write' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `delegation_id` text;--> statement-breakpoint
UPDATE `agent_runs`
SET
	`role_id` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `session_settings_revisions` AS r
			WHERE r.`session_id` = `agent_runs`.`session_id`
				AND r.`revision` = `agent_runs`.`settings_revision`
				AND r.`lead_agent_id` <> `agent_runs`.`agent_id`
		) THEN 'builtin:advisor'
		ELSE 'lead'
	END,
	`role_slug` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `session_settings_revisions` AS r
			WHERE r.`session_id` = `agent_runs`.`session_id`
				AND r.`revision` = `agent_runs`.`settings_revision`
				AND r.`lead_agent_id` <> `agent_runs`.`agent_id`
		) THEN 'advisor'
		ELSE 'lead'
	END,
	`role_display_name` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `session_settings_revisions` AS r
			WHERE r.`session_id` = `agent_runs`.`session_id`
				AND r.`revision` = `agent_runs`.`settings_revision`
				AND r.`lead_agent_id` <> `agent_runs`.`agent_id`
		) THEN 'Chief Advisor'
		ELSE NULL
	END,
	`role_capability` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `session_settings_revisions` AS r
			WHERE r.`session_id` = `agent_runs`.`session_id`
				AND r.`revision` = `agent_runs`.`settings_revision`
				AND r.`lead_agent_id` <> `agent_runs`.`agent_id`
		) THEN 'read_only'
		ELSE 'write'
	END,
	`role_persistence` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `session_settings_revisions` AS r
			WHERE r.`session_id` = `agent_runs`.`session_id`
				AND r.`revision` = `agent_runs`.`settings_revision`
				AND r.`lead_agent_id` <> `agent_runs`.`agent_id`
		) THEN 'ephemeral_cold'
		ELSE 'persistent'
	END,
	`turn_write_access` = CASE
		WHEN `collaboration_stage` IN ('plan', 'plan_review', 'code_review', 'reply', 'respond') THEN 'read_only'
		ELSE 'write'
	END;--> statement-breakpoint
CREATE INDEX `agent_runs_session_role_generation_idx` ON `agent_runs` (`session_id`,`role_id`,`binding_generation`);--> statement-breakpoint
CREATE INDEX `agent_runs_native_role_latest_idx` ON `agent_runs` (`session_id`,`role_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_native_role_generation_latest_idx` ON `agent_runs` (`session_id`,`role_id`,`binding_generation`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_runs_native_role_unacknowledged_idx` ON `agent_runs` (`session_id`,`role_id`,`created_at`) WHERE "agent_runs"."fork_source_run_id" IS NULL AND "agent_runs"."control_disposition" <> 'abandoned' AND "agent_runs"."dispatch_phase" IN ('possibly_sent', 'accepted') AND "agent_runs"."status" IN ('failed', 'interrupted', 'recovering') AND "agent_runs"."native_outcome" IS NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_user_role_artifacts_idx` ON `agent_runs` (`user_message_id`,`role_id`,`created_at`,`id`) WHERE "agent_runs"."workspace_changes_json" IS NOT NULL OR "agent_runs"."control_disposition" = 'abandoned';--> statement-breakpoint
CREATE INDEX `agent_runs_delegation_idx` ON `agent_runs` (`delegation_id`) WHERE "agent_runs"."delegation_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX `conversation_messages_visible_reply_unique`;--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `role_id` text;--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `role_slug` text;--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `role_display_name` text;--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `role_capability` text;--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `role_persistence` text;--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `delegation_id` text;--> statement-breakpoint
UPDATE `conversation_messages`
SET
	`role_id` = (SELECT ar.`role_id` FROM `agent_runs` AS ar WHERE ar.`id` = `conversation_messages`.`run_id`),
	`role_slug` = (SELECT ar.`role_slug` FROM `agent_runs` AS ar WHERE ar.`id` = `conversation_messages`.`run_id`),
	`role_display_name` = (SELECT ar.`role_display_name` FROM `agent_runs` AS ar WHERE ar.`id` = `conversation_messages`.`run_id`),
	`role_capability` = (SELECT ar.`role_capability` FROM `agent_runs` AS ar WHERE ar.`id` = `conversation_messages`.`run_id`),
	`role_persistence` = (SELECT ar.`role_persistence` FROM `agent_runs` AS ar WHERE ar.`id` = `conversation_messages`.`run_id`),
	`delegation_id` = (SELECT ar.`delegation_id` FROM `agent_runs` AS ar WHERE ar.`id` = `conversation_messages`.`run_id`)
WHERE `role` = 'assistant' AND `run_id` IS NOT NULL;--> statement-breakpoint
UPDATE `conversation_messages`
SET
	`role_id` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `sessions` AS s
			INNER JOIN `session_settings_revisions` AS r
				ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
			WHERE s.`id` = `conversation_messages`.`session_id`
				AND r.`lead_agent_id` <> `conversation_messages`.`agent_id`
		) THEN 'builtin:advisor'
		ELSE 'lead'
	END,
	`role_slug` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `sessions` AS s
			INNER JOIN `session_settings_revisions` AS r
				ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
			WHERE s.`id` = `conversation_messages`.`session_id`
				AND r.`lead_agent_id` <> `conversation_messages`.`agent_id`
		) THEN 'advisor'
		ELSE 'lead'
	END,
	`role_capability` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `sessions` AS s
			INNER JOIN `session_settings_revisions` AS r
				ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
			WHERE s.`id` = `conversation_messages`.`session_id`
				AND r.`lead_agent_id` <> `conversation_messages`.`agent_id`
		) THEN 'read_only'
		ELSE 'write'
	END,
	`role_persistence` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `sessions` AS s
			INNER JOIN `session_settings_revisions` AS r
				ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
			WHERE s.`id` = `conversation_messages`.`session_id`
				AND r.`lead_agent_id` <> `conversation_messages`.`agent_id`
		) THEN 'ephemeral_cold'
		ELSE 'persistent'
	END
WHERE `role` = 'assistant' AND `run_id` IS NULL AND `agent_id` IS NOT NULL;--> statement-breakpoint
UPDATE `conversation_messages`
SET `is_visible` = 0
WHERE `role` = 'assistant'
	AND `is_visible` = 1
	AND `run_id` IS NOT NULL
	AND `id` NOT IN (
		SELECT `id` FROM (
			SELECT `id`, ROW_NUMBER() OVER (PARTITION BY `run_id` ORDER BY `sequence` DESC) AS rn
			FROM `conversation_messages`
			WHERE `role` = 'assistant' AND `is_visible` = 1 AND `run_id` IS NOT NULL
		) WHERE rn = 1
	);--> statement-breakpoint
CREATE INDEX `conversation_messages_session_role_idx` ON `conversation_messages` (`session_id`,`role_id`,`sequence`) WHERE "conversation_messages"."role_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_messages_visible_reply_unique` ON `conversation_messages` (`run_id`) WHERE "conversation_messages"."role" = 'assistant' AND "conversation_messages"."is_visible" = 1 AND "conversation_messages"."run_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX `native_rebuild_operations_binding_idx`;--> statement-breakpoint
DROP INDEX `native_rebuild_operations_one_pending_idx`;--> statement-breakpoint
ALTER TABLE `native_rebuild_operations` ADD `role_id` text DEFAULT 'lead' NOT NULL;--> statement-breakpoint
UPDATE `native_rebuild_operations`
SET
	`role_id` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `sessions` AS s
			INNER JOIN `session_settings_revisions` AS r
				ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
			WHERE s.`id` = `native_rebuild_operations`.`session_id`
				AND r.`lead_agent_id` <> `native_rebuild_operations`.`agent_id`
		) THEN 'legacy:' || `agent_id`
		ELSE 'lead'
	END,
	`stage` = CASE
		WHEN `stage` IN ('preparing', 'creating', 'seeding', 'unconfirmed')
			AND EXISTS (
				SELECT 1 FROM `sessions` AS s
				INNER JOIN `session_settings_revisions` AS r
					ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
				WHERE s.`id` = `native_rebuild_operations`.`session_id`
					AND r.`lead_agent_id` <> `native_rebuild_operations`.`agent_id`
			) THEN CASE
				WHEN `native_work_state` IN ('pending', 'unknown') THEN 'unconfirmed'
				ELSE 'superseded'
			END
		ELSE `stage`
	END,
	`native_work_state` = CASE
		WHEN `stage` IN ('preparing', 'creating', 'seeding', 'unconfirmed')
			AND `native_work_state` = 'pending'
			AND EXISTS (
				SELECT 1 FROM `sessions` AS s
				INNER JOIN `session_settings_revisions` AS r
					ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
				WHERE s.`id` = `native_rebuild_operations`.`session_id`
					AND r.`lead_agent_id` <> `native_rebuild_operations`.`agent_id`
			) THEN 'unknown'
		ELSE `native_work_state`
	END;--> statement-breakpoint
UPDATE `native_agent_contexts`
SET `continuation_state` = 'ready',
    `recovery_reason` = NULL,
    `recovery_action` = NULL
WHERE `role_id` LIKE 'legacy:%'
  AND `continuation_state` = 'rebuilding'
  AND NOT EXISTS (
    SELECT 1 FROM `native_rebuild_operations` AS op
    WHERE op.`session_id` = `native_agent_contexts`.`session_id`
      AND op.`role_id` = `native_agent_contexts`.`role_id`
      AND op.`stage` IN ('preparing', 'creating', 'seeding', 'unconfirmed')
  );--> statement-breakpoint
UPDATE `collaboration_tasks`
SET `state_json` = json_set(
  `state_json`,
  '$.owner',
  (
    SELECT r.`lead_agent_id`
    FROM `sessions` AS s
    INNER JOIN `session_settings_revisions` AS r
      ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
    WHERE s.`id` = `collaboration_tasks`.`session_id`
  ),
  '$.reviewer',
  coalesce(
    (
      SELECT sr.`agent_id`
      FROM `session_roles` AS sr
      WHERE sr.`session_id` = `collaboration_tasks`.`session_id`
        AND sr.`id` = 'builtin:advisor'
    ),
    json_extract(`state_json`, '$.reviewer')
  ),
  '$.actor',
  CASE
    WHEN json_extract(`state_json`, '$.stage') = 'plan' THEN (
      SELECT r.`lead_agent_id`
      FROM `sessions` AS s
      INNER JOIN `session_settings_revisions` AS r
        ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
      WHERE s.`id` = `collaboration_tasks`.`session_id`
    )
    ELSE json_extract(`state_json`, '$.actor')
  END,
  '$.revision',
  coalesce(json_extract(`state_json`, '$.revision'), 0) + 1
)
WHERE `active` = 1
  AND json_valid(`state_json`)
  AND json_extract(`state_json`, '$.kind') = 'plan'
  AND coalesce(json_extract(`state_json`, '$.status'), '') <> 'complete'
  AND json_extract(`state_json`, '$.ending') IS NULL
  AND json_extract(`state_json`, '$.pendingWork') IS NULL
  AND json_extract(`state_json`, '$.rolePolicy') IS NULL
  AND EXISTS (
    SELECT 1 FROM `sessions` AS s
    INNER JOIN `session_settings_revisions` AS r
      ON r.`session_id` = s.`id` AND r.`revision` = s.`settings_revision`
    WHERE s.`id` = `collaboration_tasks`.`session_id`
      AND r.`lead_agent_id` <> json_extract(`state_json`, '$.owner')
  );--> statement-breakpoint
CREATE INDEX `native_rebuild_operations_binding_idx` ON `native_rebuild_operations` (`session_id`,`role_id`,`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `native_rebuild_operations_one_pending_idx` ON `native_rebuild_operations` (`session_id`,`role_id`) WHERE "native_rebuild_operations"."stage" IN ('preparing', 'creating', 'seeding', 'unconfirmed');--> statement-breakpoint
UPDATE `conversation_messages` SET `route_pending_agent_id` = NULL WHERE `route_pending_agent_id` IS NOT NULL;
