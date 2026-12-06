CREATE TABLE `__new_collaboration_action_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`task_id` text NOT NULL,
	`client_nonce` text NOT NULL,
	`request_digest` text NOT NULL,
	`action` text NOT NULL,
	`actor` text NOT NULL,
	`handoff_id` text NOT NULL,
	`root_receipt_id` text NOT NULL,
	`basis_json` text NOT NULL,
	`selected_finding_ids_json` text,
	`state` text NOT NULL,
	`bound_run_id` text,
	`review_state` text,
	`review_run_id` text,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `collaboration_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bound_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`review_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_collaboration_action_receipts`("id", "session_id", "task_id", "client_nonce", "request_digest", "action", "actor", "handoff_id", "root_receipt_id", "basis_json", "selected_finding_ids_json", "state", "bound_run_id", "review_state", "review_run_id", "active", "created_at", "updated_at")
SELECT "id", "session_id", "task_id", "client_nonce", "request_digest", "action", "actor", "handoff_id", "root_receipt_id",
  CASE WHEN "action" <> 'legacy_write' AND json_valid("basis_json") THEN json_remove("basis_json", '$.relayWorkRef') ELSE "basis_json" END,
  "selected_finding_ids_json", "state", "bound_run_id", "review_state", "review_run_id", "active", "created_at", "updated_at"
FROM `collaboration_action_receipts`;--> statement-breakpoint
DROP TABLE `collaboration_action_receipts`;--> statement-breakpoint
ALTER TABLE `__new_collaboration_action_receipts` RENAME TO `collaboration_action_receipts`;--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_nonce` ON `collaboration_action_receipts` (`session_id`,`client_nonce`);--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_handoff` ON `collaboration_action_receipts` (`handoff_id`) WHERE "collaboration_action_receipts"."active" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_run` ON `collaboration_action_receipts` (`bound_run_id`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_session_state` ON `collaboration_action_receipts` (`session_id`,`state`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_task_state` ON `collaboration_action_receipts` (`task_id`,`state`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_pending_review` ON `collaboration_action_receipts` (`task_id`,`id`) WHERE "collaboration_action_receipts"."review_state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX `collaboration_action_receipts_review_run` ON `collaboration_action_receipts` (`review_run_id`);--> statement-breakpoint
CREATE INDEX `collaboration_action_receipts_unsettled` ON `collaboration_action_receipts` (`id`) WHERE "collaboration_action_receipts"."bound_run_id" IS NOT NULL AND "collaboration_action_receipts"."state" IN ('bound', 'unknown');--> statement-breakpoint
UPDATE `collaboration_action_receipts`
SET `state` = 'cancelled', `active` = 0
WHERE `state` = 'available';--> statement-breakpoint
UPDATE `collaboration_tasks`
SET `state_json` = json_remove(`state_json`, '$.relayWorkRef', '$.authorization.relayWorkRef')
WHERE json_valid(`state_json`);--> statement-breakpoint
UPDATE `collaboration_tasks`
SET `state_json` = json_remove(
  `state_json`,
  '$.rolePolicy',
  '$.stageRoles',
  '$.authorization.stageRoles',
  '$.authorization.replyIntentBasis.stageRoles'
)
WHERE `active` = 1
  AND json_valid(`state_json`)
  AND json_extract(`state_json`, '$.kind') IS NOT NULL
  AND coalesce(json_extract(`state_json`, '$.status'), '') <> 'complete'
  AND json_extract(`state_json`, '$.ending') IS NULL
  AND json_extract(`state_json`, '$.pendingWork') IS NULL;--> statement-breakpoint
UPDATE `collaboration_tasks`
SET `state_json` = json_set(
  `state_json`,
  '$.automation', 'paused',
  '$.pauseReason', CASE
    WHEN json_extract(`state_json`, '$.automation') = 'paused'
      AND json_extract(`state_json`, '$.pauseReason') = 'limit'
      AND json_extract(`state_json`, '$.kind') = 'plan'
      AND json_extract(`state_json`, '$.stage') IN ('plan', 'reply')
      AND json_extract(`state_json`, '$.status') = 'waiting'
      AND json_extract(`state_json`, '$.pendingWork') IS NULL
      AND json_extract(`state_json`, '$.inputProcessing.pending') IS NULL
    THEN 'limit'
    ELSE 'restart'
  END,
  '$.revision', coalesce(json_extract(`state_json`, '$.revision'), 0) + 1
)
WHERE `active` = 1
  AND json_valid(`state_json`)
  AND json_extract(`state_json`, '$.kind') IS NOT NULL
  AND coalesce(json_extract(`state_json`, '$.status'), '') <> 'complete'
  AND json_extract(`state_json`, '$.ending') IS NULL;--> statement-breakpoint
UPDATE `workflow_turns`
SET `state_json` = json_remove(`state_json`, '$.relayWorkRef')
WHERE json_valid(`state_json`);--> statement-breakpoint
UPDATE `collaboration_inputs`
SET `queue_state` = 'paused',
    `queue_reason` = 'Application updated. Resume the queue when ready.'
WHERE `state` IN ('accepted', 'blocked')
  AND `queue_state` = 'queued';--> statement-breakpoint
UPDATE `collaboration_inputs`
SET `queue_state` = 'paused',
    `queue_reason` = 'Application updated. Resume the queue when ready.'
WHERE `state` IN ('accepted', 'blocked')
  AND `queue_state` = 'dispatching'
  AND EXISTS (
    SELECT 1 FROM `conversation_queue_operations` AS op
    WHERE op.`session_id` = `collaboration_inputs`.`session_id`
      AND op.`input_id` = `collaboration_inputs`.`id`
      AND op.`kind` = 'steer'
      AND op.`state` = 'prepared'
  );--> statement-breakpoint
UPDATE `conversation_queue_operations`
SET `state` = 'refused'
WHERE `kind` = 'steer'
  AND `state` = 'prepared';--> statement-breakpoint
UPDATE `sessions`
SET `queue_pause_reason` = 'Application updated. Resume the queue when ready.',
    `queue_revision` = `queue_revision` + 1
WHERE `id` IN (
  SELECT `session_id` FROM `collaboration_inputs`
  WHERE `state` IN ('accepted', 'blocked') AND `queue_state` = 'paused'
);--> statement-breakpoint
UPDATE `conversation_input_batches`
SET `dispatch_state` = 'cancelled'
WHERE `dispatch_state` IN ('prepared', 'paused');--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_activity`;--> statement-breakpoint
DROP TABLE IF EXISTS `run_reexecution_operations`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_recovery_attempts`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_physical_receipts`;--> statement-breakpoint
UPDATE `scheduling_budget_reservations` SET `replaces_reservation_id` = NULL WHERE `replaces_reservation_id` IS NOT NULL;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_budget_reservations`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_recovery_faults`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_runtime_owners`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_evaluations`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_handoffs`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_budget_counters`;--> statement-breakpoint
DROP TABLE IF EXISTS `relay_decisions`;--> statement-breakpoint
DROP TABLE IF EXISTS `relay_credential_receipts`;--> statement-breakpoint
DROP TABLE IF EXISTS `relay_credentials`;--> statement-breakpoint
DROP TABLE IF EXISTS `scheduling_settings`;
