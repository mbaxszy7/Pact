DROP INDEX `agent_runs_one_active_per_session`;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `fanout_batch_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_one_active_exclusive_per_session` ON `agent_runs` (`session_id`) WHERE "agent_runs"."status" IN ('starting', 'running', 'recovering') AND "agent_runs"."control_disposition" <> 'abandoned' AND ("agent_runs"."fanout_batch_id" IS NULL OR "agent_runs"."turn_write_access" <> 'read_only');--> statement-breakpoint
CREATE INDEX `agent_runs_active_per_session_idx` ON `agent_runs` (`session_id`) WHERE "agent_runs"."status" IN ('starting', 'running', 'recovering') AND "agent_runs"."control_disposition" <> 'abandoned';--> statement-breakpoint
CREATE INDEX `agent_runs_fanout_batch_idx` ON `agent_runs` (`session_id`,`fanout_batch_id`) WHERE "agent_runs"."fanout_batch_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `conversation_messages` ADD `fanout_batch_id` text;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `fanout_batch_id` text;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `clarification_json` text;--> statement-breakpoint
CREATE INDEX `role_delegations_fanout_batch_idx` ON `role_delegations` (`session_id`,`fanout_batch_id`) WHERE "role_delegations"."fanout_batch_id" IS NOT NULL;