CREATE TABLE `workspace_review_evidence` (
	`run_id` text PRIMARY KEY NOT NULL,
	`checkout_id` text NOT NULL,
	`baseline` text,
	`completion` text,
	`delivery` text,
	`formal` integer DEFAULT false NOT NULL,
	`verified` integer DEFAULT false NOT NULL,
	`partial_paths` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_partial_writes` ON `workspace_review_evidence` (`checkout_id`,`updated_at`) WHERE "workspace_review_evidence"."partial_paths" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `workspace_write_leases` (
	`token` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`checkout_id` text NOT NULL,
	`canonical_root` text NOT NULL,
	`git_common_dir` text,
	`run_id` text,
	`effect_run_id` text,
	`prior_run_id` text,
	`recording` integer NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_write_leases_checkout_id_unique` ON `workspace_write_leases` (`checkout_id`) WHERE "workspace_write_leases"."prior_run_id" IS NULL AND substr("workspace_write_leases"."token",1,7)<>'legacy:';--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_write_leases_run_id_unique` ON `workspace_write_leases` (`run_id`);--> statement-breakpoint
DROP INDEX `agent_runs_one_active_exclusive_per_session`;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_one_persistent_lead` ON `agent_runs` (`session_id`) WHERE "agent_runs"."status" IN ('starting','running','recovering') AND "agent_runs"."control_disposition" <> 'abandoned' AND "agent_runs"."role_id"='lead' AND "agent_runs"."role_persistence"='persistent';--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_one_active_exclusive_per_session` ON `agent_runs` (`session_id`) WHERE "agent_runs"."status" IN ('starting', 'running', 'recovering') AND "agent_runs"."control_disposition" <> 'abandoned' AND ("agent_runs"."fanout_batch_id" IS NULL OR "agent_runs"."turn_write_access" <> 'read_only') AND NOT ("agent_runs"."role_id" = 'lead' AND "agent_runs"."role_persistence" = 'persistent' AND "agent_runs"."run_purpose" = 'ordinary' AND "agent_runs"."turn_write_access" = 'read_only' AND "agent_runs"."collaboration_task_id" IS NULL AND "agent_runs"."delegation_id" IS NULL) AND NOT ("agent_runs"."run_purpose" = 'delegated_specialist' AND "agent_runs"."delegation_id" IS NOT NULL AND "agent_runs"."role_id" <> 'lead' AND "agent_runs"."role_capability" IS 'read_only' AND "agent_runs"."role_persistence" = 'ephemeral_cold' AND "agent_runs"."turn_write_access" = 'read_only');--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `waiting_for_write_lease` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Retain unresolved pre-upgrade native writers. A recording root is stronger
-- than the session's current project path after a worktree switch.
INSERT INTO workspace_write_leases(token,session_id,checkout_id,canonical_root,run_id,recording,created_at)
SELECT 'legacy:'||r.id,r.session_id,'legacy:'||r.id,coalesce(w.root,t.canonical_path,p.directory_path),
 r.id,CASE WHEN w.state='recording' THEN 1 ELSE 0 END,r.created_at
FROM agent_runs r JOIN sessions s ON s.id=r.session_id JOIN projects p ON p.id=s.project_id
LEFT JOIN session_worktrees t ON t.id=s.worktree_id LEFT JOIN workspace_change_sets w ON w.run_id=r.id
WHERE r.fork_source_run_id IS NULL AND r.turn_write_access='write'
 AND r.native_effects_state IN ('pending','unknown');
