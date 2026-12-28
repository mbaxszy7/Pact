ALTER TABLE `session_fork_operations` ADD `workspace_mode` text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE `session_fork_operations` ADD `source_workspace_root` text;--> statement-breakpoint
ALTER TABLE `session_fork_operations` ADD `target_workspace_root` text;--> statement-breakpoint
ALTER TABLE `session_fork_operations` ADD `workspace_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `session_fork_operations` ADD `checkpoint_id` text CONSTRAINT `session_forks_workspace_check` CHECK (
  (workspace_mode = 'main' AND source_workspace_root IS NULL AND target_workspace_root IS NULL AND checkpoint_id IS NULL)
  OR (workspace_mode = 'worktree' AND source_workspace_root IS NOT NULL AND target_workspace_root IS NOT NULL AND checkpoint_id IS NOT NULL)
);--> statement-breakpoint
UPDATE session_fork_operations SET workspace_generation = COALESCE((SELECT workspace_generation FROM sessions WHERE sessions.id = session_fork_operations.session_id), 0);--> statement-breakpoint
CREATE INDEX `agent_event_journal_worktree_fork_sync_idx` ON `agent_event_journal` (`session_id`,`sequence`) WHERE "agent_event_journal"."event_type" = 'workspace.checkpoint_worktree_forked';
