CREATE TABLE `search_backfill_state` (
	`source_kind` text PRIMARY KEY NOT NULL,
	`cursor_key` text DEFAULT '' NOT NULL,
	`completed` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `search_documents` (
	`doc_id` integer PRIMARY KEY NOT NULL,
	`entity_kind` text NOT NULL,
	`entity_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text,
	`parent_session_id` text,
	`message_id` text,
	`message_sequence` integer,
	`run_id` text,
	`file_path` text,
	`line_number` integer,
	`title` text NOT NULL,
	`subtitle` text DEFAULT '' NOT NULL,
	`body_text` text NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`is_archived` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `search_documents_entity_unique` ON `search_documents` (`entity_kind`,`entity_id`);--> statement-breakpoint
CREATE INDEX `search_documents_project_archived_updated_idx` ON `search_documents` (`project_id`,`is_archived`,`updated_at`,`doc_id`);--> statement-breakpoint
CREATE INDEX `search_documents_project_updated_idx` ON `search_documents` (`project_id`,`updated_at`,`doc_id`);--> statement-breakpoint
CREATE INDEX `search_documents_project_kind_archived_updated_idx` ON `search_documents` (`project_id`,`entity_kind`,`is_archived`,`updated_at`,`doc_id`);--> statement-breakpoint
CREATE INDEX `search_documents_session_kind_idx` ON `search_documents` (`session_id`,`entity_kind`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `search_fts` USING fts5(
	title,
	subtitle,
	body_text,
	content='search_documents',
	content_rowid='doc_id',
	tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `search_documents_fts_ai` AFTER INSERT ON `search_documents` BEGIN
	INSERT INTO `search_fts`(`rowid`, `title`, `subtitle`, `body_text`)
	VALUES (new.`doc_id`, new.`title`, new.`subtitle`, new.`body_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `search_documents_fts_ad` AFTER DELETE ON `search_documents` BEGIN
	INSERT INTO `search_fts`(`search_fts`, `rowid`, `title`, `subtitle`, `body_text`)
	VALUES ('delete', old.`doc_id`, old.`title`, old.`subtitle`, old.`body_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `search_documents_fts_au` AFTER UPDATE OF `title`, `subtitle`, `body_text` ON `search_documents` BEGIN
	INSERT INTO `search_fts`(`search_fts`, `rowid`, `title`, `subtitle`, `body_text`)
	VALUES ('delete', old.`doc_id`, old.`title`, old.`subtitle`, old.`body_text`);
	INSERT INTO `search_fts`(`rowid`, `title`, `subtitle`, `body_text`)
	VALUES (new.`doc_id`, new.`title`, new.`subtitle`, new.`body_text`);
END;
--> statement-breakpoint
INSERT OR IGNORE INTO `search_backfill_state` (`source_kind`, `cursor_key`, `completed`, `updated_at`) VALUES
	('session', '', 0, '1970-01-01T00:00:00.000Z'),
	('worktree', '', 0, '1970-01-01T00:00:00.000Z'),
	('message', '', 0, '1970-01-01T00:00:00.000Z'),
	('comment', '', 0, '1970-01-01T00:00:00.000Z'),
	('plan', '', 0, '1970-01-01T00:00:00.000Z'),
	('review_finding', '', 0, '1970-01-01T00:00:00.000Z');
