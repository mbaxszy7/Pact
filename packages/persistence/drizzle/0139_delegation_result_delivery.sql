CREATE TABLE `result_deliveries` (
	`session_id` text NOT NULL,
	`task_id` text NOT NULL,
	`origin_run_id` text NOT NULL,
	`intent_revision` integer NOT NULL,
	`result_revision` integer NOT NULL,
	`triaged_revision` integer DEFAULT 0 NOT NULL,
	`lead_delivery_state` text DEFAULT 'pending' NOT NULL,
	`delivery_run_id` text,
	`delivery_intent_revision` integer,
	PRIMARY KEY(`task_id`, `result_revision`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `role_delegations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "delivery_revisions" CHECK(intent_revision >= 0 AND result_revision >= 1 AND triaged_revision BETWEEN 0 AND result_revision),
	CONSTRAINT "delivery_owner" CHECK((lead_delivery_state IN ('pending','superseded') AND delivery_run_id IS NULL AND delivery_intent_revision IS NULL) OR (lead_delivery_state IN ('claimed','accepted','unknown') AND delivery_run_id IS NOT NULL AND delivery_intent_revision IS NOT NULL AND delivery_intent_revision >= 0))
);
--> statement-breakpoint
CREATE INDEX `result_deliveries_consumer_idx` ON `result_deliveries` (`delivery_run_id`) WHERE "result_deliveries"."delivery_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `result_deliveries_pending_idx` ON `result_deliveries` (`session_id`,`origin_run_id`,`task_id`) WHERE "result_deliveries"."lead_delivery_state"='pending';--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `run_purpose` text DEFAULT 'ordinary' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `handoff_cursor_sequence` integer;--> statement-breakpoint
ALTER TABLE `role_delegations` ADD `intent_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `intent_revision` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE sessions SET intent_revision=coalesce((
  SELECT max(m.sequence)+1 FROM conversation_messages m
  WHERE m.session_id=sessions.id AND m.role='user' AND m.is_visible=1
),0);
--> statement-breakpoint
UPDATE role_delegations SET intent_revision=coalesce((
  SELECT m.sequence+1 FROM conversation_messages m
  WHERE m.id=role_delegations.root_user_message_id AND m.session_id=role_delegations.session_id
),0);
--> statement-breakpoint
UPDATE agent_runs SET run_purpose=CASE
  WHEN delegation_id IS NOT NULL AND role_id='lead' THEN 'delegation_clarification'
  WHEN delegation_id IS NOT NULL THEN 'delegated_specialist'
  ELSE 'delegation_synthesis' END
WHERE delegation_id IS NOT NULL OR id IN (
  SELECT resume_lead_run_id FROM role_delegations WHERE resume_lead_run_id IS NOT NULL
);
--> statement-breakpoint
-- A link proves ownership only. Do not promote ambiguous pre-upgrade attempts to receipts.
INSERT INTO result_deliveries(session_id,task_id,origin_run_id,intent_revision,result_revision,
  lead_delivery_state,delivery_run_id,delivery_intent_revision)
SELECT d.session_id,d.id,d.parent_run_id,d.intent_revision,1,
  CASE
    WHEN d.status='cancelled' THEN 'superseded'
    WHEN d.resume_lead_run_id IS NULL THEN
      CASE WHEN d.resume_claimed_at IS NULL OR d.resume_failed_at IS NOT NULL THEN 'pending' ELSE 'superseded' END
    WHEN r.id IS NULL THEN 'unknown'
    WHEN r.dispatch_phase='accepted' OR (r.dispatch_phase='ended' AND r.native_turn_id IS NOT NULL) THEN 'accepted'
    -- Match isConfirmedUnstartedRunFields(run, false) before retaining an unstarted claim.
    WHEN r.status <> 'completed' AND r.dispatch_phase IN ('not_sent','rejected')
      AND r.native_turn_id IS NULL AND r.native_outcome IS NULL
      AND coalesce(r.failure_kind,'') NOT IN ('unknown_delivery','user_stopped')
      AND (r.native_effects_state='not_dispatched' OR (r.native_effects_state='settled'
        AND r.native_effects_reason IN ('workflow_input_withheld','native_turn_not_started'))) THEN 'claimed'
    ELSE 'unknown' END,
  CASE WHEN d.status <> 'cancelled' THEN d.resume_lead_run_id END,
  CASE WHEN d.status <> 'cancelled' AND d.resume_lead_run_id IS NOT NULL THEN d.intent_revision END
FROM role_delegations d LEFT JOIN agent_runs r ON r.id=d.resume_lead_run_id
  AND r.session_id=d.session_id AND r.role_id='lead' AND r.role_persistence='persistent' AND r.user_message_id=d.root_user_message_id AND r.fork_source_run_id IS NULL
WHERE d.status IN ('completed','failed','declined','cancelled');
--> statement-breakpoint
CREATE TRIGGER result_delivery_insert AFTER INSERT ON role_delegations
WHEN NEW.status IN ('completed','failed','declined','cancelled')
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
  INSERT INTO result_deliveries(session_id,task_id,origin_run_id,intent_revision,result_revision,lead_delivery_state)
  VALUES(NEW.session_id, NEW.id, NEW.parent_run_id, NEW.intent_revision,
    coalesce((SELECT max(result_revision) FROM result_deliveries WHERE task_id=NEW.id),0)+1,
    CASE WHEN NEW.status='cancelled' OR (NEW.resume_claimed_at IS NOT NULL AND NEW.resume_failed_at IS NULL)
      THEN 'superseded' ELSE 'pending' END);
END;
--> statement-breakpoint
CREATE TRIGGER result_delivery_settle AFTER UPDATE OF status, result_summary, outcome_kind, outcome_code ON role_delegations
WHEN NEW.status IN ('completed','failed','declined','cancelled') AND (OLD.status<>NEW.status OR OLD.result_summary IS NOT NEW.result_summary
  OR OLD.outcome_kind IS NOT NEW.outcome_kind OR OLD.outcome_code IS NOT NEW.outcome_code)
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
  INSERT INTO result_deliveries(session_id,task_id,origin_run_id,intent_revision,result_revision,lead_delivery_state)
  VALUES(NEW.session_id, NEW.id, NEW.parent_run_id, NEW.intent_revision,
    coalesce((SELECT max(result_revision) FROM result_deliveries WHERE task_id=NEW.id),0)+1,
    CASE WHEN NEW.status='cancelled' OR (NEW.resume_claimed_at IS NOT NULL AND NEW.resume_failed_at IS NULL)
      THEN 'superseded' ELSE 'pending' END);
END;
--> statement-breakpoint
CREATE TRIGGER result_delivery_reopen AFTER UPDATE OF status ON role_delegations
WHEN OLD.status IN ('completed','failed','declined','cancelled') AND NEW.status NOT IN ('completed','failed','declined','cancelled')
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
END;
--> statement-breakpoint
-- Explicit Stop or expiration of a paused retry. A preparation-only claim never clears a failure.
CREATE TRIGGER result_delivery_revoke AFTER UPDATE OF resume_failed_at ON role_delegations
WHEN NEW.resume_failed_at IS NULL AND NEW.resume_claimed_at IS NOT NULL
  AND NEW.resume_lead_run_id IS NULL AND OLD.resume_lead_run_id IS NULL
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
END;
--> statement-breakpoint
-- Cover live dispatch, normalized turn events and cold evidence in their own write transaction.
CREATE TRIGGER result_delivery_receipt AFTER UPDATE OF dispatch_phase,native_turn_id,failure_kind,native_effects_state ON agent_runs
WHEN NEW.run_purpose='delegation_synthesis' AND NEW.fork_source_run_id IS NULL
  AND NEW.role_id='lead' AND NEW.role_persistence='persistent'
BEGIN
  UPDATE result_deliveries SET lead_delivery_state=CASE
    WHEN NEW.dispatch_phase='accepted' OR (NEW.dispatch_phase='ended' AND NEW.native_turn_id IS NOT NULL)
      THEN 'accepted'
    WHEN NEW.dispatch_phase IN ('possibly_sent','ended') OR NEW.failure_kind='unknown_delivery'
      OR NEW.native_effects_state='unknown'
      THEN 'unknown'
    ELSE lead_delivery_state END
  WHERE delivery_run_id=NEW.id AND session_id=NEW.session_id AND lead_delivery_state IN ('claimed','unknown');
END;
