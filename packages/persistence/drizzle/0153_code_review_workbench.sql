CREATE TABLE `workspace_review_decisions` (
	`session_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`file_path` text NOT NULL,
	`hunk_key` text NOT NULL,
	`decision` text NOT NULL,
	`base_hash` text,
	`modified_hash` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `scope_key`, `file_path`, `hunk_key`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_review_decisions_session_scope_idx` ON `workspace_review_decisions` (`session_id`,`scope_key`);--> statement-breakpoint
CREATE INDEX `agent_event_journal_hunk_reject_sync_idx` ON `agent_event_journal` (`session_id`,`sequence`) WHERE "agent_event_journal"."event_type" = 'workspace.hunk_rejected';