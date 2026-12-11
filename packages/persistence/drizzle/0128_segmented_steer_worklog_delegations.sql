DROP INDEX `conversation_messages_visible_reply_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_messages_visible_segment_reply_unique` ON `conversation_messages` (`run_id`,`reply_to_message_id`) WHERE "conversation_messages"."role" = 'assistant' AND "conversation_messages"."is_visible" = 1 AND "conversation_messages"."run_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_run_activities` ADD `segment_ordinal` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_run_activities_run_segment_sequence_idx` ON `agent_run_activities` (`run_id`,`segment_ordinal`,`sequence`);--> statement-breakpoint
ALTER TABLE `conversation_output_snapshots` ADD `prefix_chars` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `conversation_output_snapshots` ADD `seam_chars` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `conversation_output_snapshots` ADD `frozen_at` text;--> statement-breakpoint
CREATE INDEX `role_delegations_session_parent_ordinal_idx` ON `role_delegations` (`session_id`,`parent_run_id`,`turn_sequence_ordinal`);--> statement-breakpoint
CREATE INDEX `role_delegations_session_prestart_terminal_idx` ON `role_delegations` (`session_id`,`updated_at`,`id`) WHERE "role_delegations"."specialist_run_id" IS NULL AND "role_delegations"."status" IN ('failed', 'declined', 'cancelled');--> statement-breakpoint
UPDATE `agent_run_activities`
SET `segment_ordinal` = (
  SELECT MAX(s.`ordinal`)
  FROM `conversation_output_snapshots` s
  JOIN `conversation_messages` m ON m.`id` = s.`source_message_id`
  WHERE s.`run_id` = `agent_run_activities`.`run_id` AND m.`is_visible` = 1
)
WHERE EXISTS (
  SELECT 1
  FROM `conversation_output_snapshots` s
  JOIN `conversation_messages` m ON m.`id` = s.`source_message_id`
  WHERE s.`run_id` = `agent_run_activities`.`run_id` AND m.`is_visible` = 1 AND s.`ordinal` > 0
);--> statement-breakpoint
UPDATE `conversation_output_snapshots`
SET `frozen` = 1,
    `frozen_at` = COALESCE(`frozen_at`, (SELECT `updated_at` FROM `agent_runs` WHERE `id` = `conversation_output_snapshots`.`run_id`))
WHERE `source_message_id` IS NULL
  AND `frozen` = 0
  AND EXISTS (
    SELECT 1 FROM `agent_runs` r
    WHERE r.`id` = `conversation_output_snapshots`.`run_id`
      AND r.`status` = 'completed'
      AND r.`native_outcome` = 'completed'
      AND r.`dispatch_phase` = 'ended'
      AND NOT EXISTS (
        SELECT 1 FROM `agent_event_journal` j
        WHERE j.`run_id` = r.`id` AND j.`event_type` = 'pact.output_unavailable'
      )
  );--> statement-breakpoint
UPDATE `conversation_messages`
SET `state` = 'complete'
WHERE `role` = 'assistant'
  AND `is_visible` = 1
  AND `state` <> 'complete'
  AND length(CAST(trim(`content`) AS BLOB)) > 0
  AND EXISTS (
    SELECT 1 FROM `conversation_output_snapshots` s
    WHERE s.`source_message_id` = `conversation_messages`.`id`
      AND s.`frozen` = 1
  );--> statement-breakpoint
UPDATE `conversation_output_snapshots`
SET `prefix_chars` = COALESCE((
  SELECT SUM(length(CAST(m.`content` AS BLOB)))
  FROM `conversation_output_snapshots` prev
  JOIN `conversation_messages` m ON m.`id` = prev.`source_message_id`
  WHERE prev.`run_id` = `conversation_output_snapshots`.`run_id`
    AND prev.`ordinal` < `conversation_output_snapshots`.`ordinal`
    AND m.`is_visible` = 1
), 0)
WHERE `ordinal` > 0 AND `prefix_chars` = 0;