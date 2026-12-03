CREATE TEMP TABLE `_pact_0107_unfinished_undos` AS
SELECT
	`i`.`id` AS `id`,
	`s`.`project_id` AS `project_id`,
	`s`.`session_id` AS `session_id`,
	`s`.`root` AS `root`,
	`s`.`root_device` AS `root_device`,
	`s`.`root_inode` AS `root_inode`,
	`i`.`created_at` AS `created_at`,
	`i`.`updated_at` AS `updated_at`
FROM `workspace_change_intents` `i`
INNER JOIN `workspace_change_sets` `s` ON `s`.`id` = `i`.`change_set_id`
WHERE `i`.`kind` = 'undo' AND `i`.`reconciled_at` IS NULL AND (`i`.`status` <> 'applied' OR `s`.`state` <> 'undone');--> statement-breakpoint
UPDATE `agent_runs`
SET `workspace_recording_unavailable_reason` = 'Recorded before upgrading to Git Checkpoints.'
WHERE `workspace_recording_unavailable_reason` IS NULL
	AND `id` IN (
		SELECT `s`.`run_id`
		FROM `workspace_change_sets` `s`
		INNER JOIN `workflow_turns` `w` ON `w`.`run_id` = `s`.`run_id`
		WHERE `w`.`stage` IN ('collaborate', 'implement', 'repair')
			AND `s`.`state` <> 'undone'
			AND (
				`s`.`file_count` > 0
				OR EXISTS (
					SELECT 1
					FROM `workspace_file_changes` `f`
					WHERE `f`.`change_set_id` = `s`.`id` AND `f`.`hidden` = 0
				)
			)
	);--> statement-breakpoint
DROP TABLE `workspace_change_intents`;--> statement-breakpoint
DROP TABLE `workspace_file_changes`;--> statement-breakpoint
DROP TABLE `workspace_change_sets`;--> statement-breakpoint
DROP TABLE `workspace_blobs`;--> statement-breakpoint
UPDATE `agent_runs` SET `workspace_changes_json` = NULL WHERE `workspace_changes_json` IS NOT NULL;--> statement-breakpoint
DELETE FROM `pact_schema_meta` WHERE `key` = 'workspace_storage_bytes';--> statement-breakpoint
CREATE TABLE `session_checkpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text,
	`sequence` integer NOT NULL,
	`kind` text NOT NULL,
	`ref_name` text NOT NULL,
	`commit_oid` text NOT NULL,
	`tree_oid` text NOT NULL,
	`head_commit_oid` text,
	`pinned` integer DEFAULT false NOT NULL,
	`source_checkpoint_id` text,
	`root_device` text,
	`root_inode` text,
	`skipped_paths_json` text DEFAULT '[]' NOT NULL,
	`incomplete` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_checkpoints_session_sequence_unique` ON `session_checkpoints` (`session_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_checkpoints_project_ref_unique` ON `session_checkpoints` (`project_id`,`ref_name`);--> statement-breakpoint
CREATE INDEX `session_checkpoints_project_tree_idx` ON `session_checkpoints` (`project_id`,`tree_oid`);--> statement-breakpoint
CREATE INDEX `session_checkpoints_session_created_idx` ON `session_checkpoints` (`session_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `workspace_change_sets` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`session_id` text NOT NULL,
	`project_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`root` text NOT NULL,
	`root_device` text,
	`root_inode` text,
	`pre_checkpoint_id` text,
	`post_checkpoint_id` text,
	`pre_tree_oid` text,
	`post_tree_oid` text,
	`state` text DEFAULT 'recording' NOT NULL,
	`file_count` integer DEFAULT 0 NOT NULL,
	`additions` integer DEFAULT 0 NOT NULL,
	`deletions` integer DEFAULT 0 NOT NULL,
	`undo_unavailable_reason` text,
	`effects_uncertain` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`finalized_at` text,
	`projection_pending` integer DEFAULT true NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`pre_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`post_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_change_sets_run_id_unique` ON `workspace_change_sets` (`run_id`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_root_state_idx` ON `workspace_change_sets` (`root`,`state`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_session_created_idx` ON `workspace_change_sets` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_project_pre_tree_idx` ON `workspace_change_sets` (`project_id`,`pre_tree_oid`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_project_post_tree_idx` ON `workspace_change_sets` (`project_id`,`post_tree_oid`);--> statement-breakpoint
CREATE INDEX `workspace_change_sets_reconcile_id_idx` ON `workspace_change_sets` (`id`) WHERE "workspace_change_sets"."projection_pending" = 1 OR "workspace_change_sets"."state" = 'recording' OR "workspace_change_sets"."finalized_at" IS NULL;--> statement-breakpoint
CREATE TABLE `workspace_file_changes` (
	`change_set_id` text NOT NULL,
	`path` text NOT NULL,
	`previous_path` text,
	`kind` text NOT NULL,
	`before_blob_oid` text,
	`before_sha256` text,
	`before_bytes` integer NOT NULL,
	`before_mode` integer NOT NULL,
	`after_blob_oid` text,
	`after_sha256` text,
	`after_bytes` integer NOT NULL,
	`after_mode` integer NOT NULL,
	`additions` integer,
	`deletions` integer,
	`hidden` integer DEFAULT false NOT NULL,
	`undone` integer DEFAULT false NOT NULL,
	`reason` text,
	PRIMARY KEY(`change_set_id`, `path`),
	FOREIGN KEY (`change_set_id`) REFERENCES `workspace_change_sets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `workspace_restore_ops` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`change_set_id` text,
	`kind` text NOT NULL,
	`status` text DEFAULT 'applying' NOT NULL,
	`root` text NOT NULL,
	`root_device` text,
	`root_inode` text,
	`protective_checkpoint_id` text,
	`target_checkpoint_id` text,
	`targets_json` text DEFAULT '[]' NOT NULL,
	`reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`change_set_id`) REFERENCES `workspace_change_sets`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`protective_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`target_checkpoint_id`) REFERENCES `session_checkpoints`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_root_status_idx` ON `workspace_restore_ops` (`root`,`status`);--> statement-breakpoint
CREATE INDEX `workspace_restore_ops_status_idx` ON `workspace_restore_ops` (`status`);--> statement-breakpoint
INSERT INTO `workspace_restore_ops` (`id`, `project_id`, `session_id`, `change_set_id`, `kind`, `status`, `root`, `root_device`, `root_inode`, `protective_checkpoint_id`, `target_checkpoint_id`, `targets_json`, `reason`, `created_at`, `updated_at`)
SELECT `id`, `project_id`, `session_id`, NULL, 'undo', 'recovery_required', `root`, `root_device`, `root_inode`, NULL, NULL, '[]', 'An earlier Undo was interrupted before upgrading to Git Checkpoints. Verify your Project files with Git before performing further Undo operations.', `created_at`, `updated_at`
FROM `_pact_0107_unfinished_undos`;--> statement-breakpoint
DROP TABLE `_pact_0107_unfinished_undos`;
