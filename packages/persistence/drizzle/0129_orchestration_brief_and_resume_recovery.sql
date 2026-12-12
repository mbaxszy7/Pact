ALTER TABLE `role_delegations` ADD `brief` text;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `outcome_kind` text;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `repo_modified_paths_json` text;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `resume_failure_reason` text;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `resume_failed_at` text;--> statement-breakpoint
CREATE INDEX `role_delegations_session_resume_failed_idx` ON `role_delegations` (`session_id`,`updated_at`,`id`) WHERE "role_delegations"."resume_failed_at" IS NOT NULL AND "role_delegations"."resume_lead_run_id" IS NULL;--> statement-breakpoint
CREATE INDEX `role_delegations_session_settled_summary_idx` ON `role_delegations` (`session_id`,`updated_at`,`id`) WHERE "role_delegations"."resume_claimed_at" IS NOT NULL AND "role_delegations"."resume_failed_at" IS NULL AND (("role_delegations"."status" IN ('completed', 'failed', 'declined') AND (("role_delegations"."fanout_batch_id" IS NOT NULL AND "role_delegations"."clarification_json" IS NOT NULL) OR "role_delegations"."outcome_kind" IS NOT NULL OR "role_delegations"."repo_modified_paths_json" IS NOT NULL)) OR ("role_delegations"."status" = 'cancelled' AND "role_delegations"."repo_modified_paths_json" IS NOT NULL));--> statement-breakpoint
UPDATE `role_delegations`
SET `resume_failed_at` = `updated_at`,
    `resume_failure_reason` = 'upgrade_backfill'
WHERE `status` IN ('completed', 'declined', 'failed')
  AND `resume_claimed_at` IS NOT NULL
  AND `resume_lead_run_id` IS NULL
  AND `resume_failed_at` IS NULL
  AND (`decline_reason` IS NULL OR `decline_reason` NOT IN ('user_stopped', 'workspace_changes_record_failed'))
  AND EXISTS (
    SELECT 1 FROM `sessions` s
    WHERE s.`id` = `role_delegations`.`session_id`
      AND s.`status` <> 'archived'
      AND s.`archived_at` IS NULL
  )
  AND EXISTS (
    SELECT 1 FROM `agent_event_journal` e
    WHERE e.`session_id` = `role_delegations`.`session_id`
      AND e.`event_type` = 'delegation.lead_resume_failed'
      AND (
        json_extract(e.`payload`, '$.delegationId') = `role_delegations`.`id`
        OR (
          `role_delegations`.`fanout_batch_id` IS NOT NULL
          AND json_extract(e.`payload`, '$.fanoutBatchId') = `role_delegations`.`fanout_batch_id`
        )
      )
      AND COALESCE(json_extract(e.`payload`, '$.reason'), '') NOT LIKE 'Delegated changes could not be recorded safely:%'
      AND COALESCE(json_extract(e.`payload`, '$.reason'), '') <> 'resume_suppressed'
  )
  AND NOT EXISTS (
    SELECT 1 FROM `agent_event_journal` e_stop
    WHERE e_stop.`session_id` = `role_delegations`.`session_id`
      AND e_stop.`event_type` = 'run.interrupted'
      AND (
        json_extract(e_stop.`payload`, '$.userStopped') = 1
        OR json_extract(e_stop.`payload`, '$.failureKind') = 'user_stopped'
      )
      AND e_stop.`created_at` >= `role_delegations`.`resume_claimed_at`
  )
  AND NOT EXISTS (
    SELECT 1 FROM `conversation_messages` m_root, `conversation_messages` m_newer
    WHERE m_root.`id` = `role_delegations`.`root_user_message_id`
      AND m_newer.`session_id` = `role_delegations`.`session_id`
      AND m_newer.`role` = 'user'
      AND m_newer.`sequence` > m_root.`sequence`
      AND (
        m_newer.`run_id` IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM `agent_runs` r_steer
          WHERE r_steer.`id` = m_newer.`run_id`
            AND r_steer.`session_id` = `role_delegations`.`session_id`
            AND r_steer.`user_message_id` = `role_delegations`.`root_user_message_id`
        )
      )
  );
