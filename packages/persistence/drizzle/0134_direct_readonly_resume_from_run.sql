ALTER TABLE `agent_runs` ADD `resume_from_run_id` text;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `native_thread_persisted` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_runs_session_agent_native_session_idx` ON `agent_runs` (`session_id`,`agent_id`,`native_session_id`) WHERE "agent_runs"."native_session_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `resume_from_run_id` text;--> statement-breakpoint
UPDATE `agent_runs`
SET `native_thread_persisted` = 1
WHERE `delegation_id` IS NOT NULL
  AND `fork_source_run_id` IS NULL
  AND `role_id` != 'lead'
  AND `role_persistence` = 'ephemeral_cold'
  AND `role_capability` = 'read_only'
  AND `turn_write_access` = 'read_only'
  AND `collaboration_stage` IS NULL
  AND `status` = 'completed'
  AND `native_effects_state` = 'settled'
  AND `native_session_id` IS NOT NULL
  AND length(trim(`native_session_id`)) > 0
  AND EXISTS (
    SELECT 1 FROM `sessions` AS s
    WHERE s.`id` = `agent_runs`.`session_id`
      AND s.`parent_session_id` IS NULL
  )
  AND EXISTS (
    SELECT 1 FROM `role_delegations` AS rd
    JOIN `agent_runs` AS pr ON pr.`id` = rd.`parent_run_id` AND pr.`session_id` = rd.`session_id`
    WHERE rd.`id` = `agent_runs`.`delegation_id`
      AND rd.`session_id` = `agent_runs`.`session_id`
      AND rd.`status` = 'completed'
      AND rd.`specialist_run_id` = `agent_runs`.`id`
      AND rd.`capability` = 'read_only'
      AND rd.`turn_write_access` = 'read_only'
      AND rd.`role_persistence` = 'ephemeral_cold'
      AND (
        `agent_runs`.`agent_id` != 'codex'
        OR rd.`resume_from_delegation_id` IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM `role_delegations` AS child
          WHERE child.`session_id` = rd.`session_id`
            AND child.`resume_from_delegation_id` = rd.`id`
            AND child.`status` = 'completed'
        )
      )
      AND (pr.`collaboration_stage` IS NULL OR pr.`collaboration_stage` IN ('implement', 'repair', 'collaborate'))
      AND NOT EXISTS (
        SELECT 1 FROM `workflow_turns` AS wt
        WHERE wt.`run_id` = pr.`id`
          AND wt.`stage` NOT IN ('implement', 'repair', 'collaborate')
      )
      AND NOT EXISTS (
        SELECT 1 FROM `collaboration_turn_authorizations` AS cta
        WHERE cta.`run_id` = pr.`id`
          AND (
            json_extract(cta.`authorization_json`, '$.replyIntentBasis.kind') = 'ask_only'
            OR (
              json_extract(cta.`authorization_json`, '$.stage') IS NOT NULL
              AND json_extract(cta.`authorization_json`, '$.stage') NOT IN ('implement', 'repair', 'collaborate')
            )
          )
      )
  );