CREATE INDEX `conversation_body_inputs_committed_answer_idx` ON `conversation_body_inputs` (`committed_message_id`) WHERE "conversation_body_inputs"."committed_message_id" IS NOT NULL AND "conversation_body_inputs"."purpose"='answer';
--> statement-breakpoint
CREATE TABLE `incremental_triages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`batch_id` text NOT NULL,
	`origin_run_id` text NOT NULL,
	`intent_revision` integer NOT NULL,
	`settings_revision` integer NOT NULL,
	`started_ms` integer NOT NULL,
	`attempt` integer NOT NULL,
	`observed_json` text NOT NULL,
	`phase` text NOT NULL,
	`decision_json` text,
	`lead_run_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`origin_run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "triage_attempt_cap" CHECK(attempt IN (1,2))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `triage_session_active` ON `incremental_triages` (`session_id`) WHERE "incremental_triages"."phase"='analyzing';--> statement-breakpoint
CREATE UNIQUE INDEX `triage_batch_attempt` ON `incremental_triages` (`session_id`,`batch_id`,`attempt`);--> statement-breakpoint
CREATE INDEX `triage_pending_escalations` ON `incremental_triages` (`session_id`,`started_ms`) WHERE "incremental_triages"."phase"='escalated' AND "incremental_triages"."lead_run_id" IS NULL;
--> statement-breakpoint
ALTER TABLE `result_deliveries` ADD `revoked_at` text;
--> statement-breakpoint
-- User turns may claim ready reports without converting the turn to a synthesis.
-- Release only positively unsent claims. A terminal run alone never proves non-delivery.
CREATE TRIGGER user_result_delivery_receipt
AFTER UPDATE OF status,dispatch_phase,native_turn_id,failure_kind,native_effects_state,native_effects_reason ON agent_runs
WHEN NEW.run_purpose='ordinary' AND NEW.fork_source_run_id IS NULL
 AND NEW.role_id='lead' AND NEW.role_persistence='persistent'
 AND EXISTS(SELECT 1 FROM result_deliveries WHERE delivery_run_id=NEW.id AND lead_delivery_state IN ('claimed','unknown'))
BEGIN
  UPDATE result_deliveries SET lead_delivery_state=CASE
    WHEN NEW.status IN ('failed','interrupted') AND coalesce(NEW.failure_kind,'')<>'unknown_delivery' AND NEW.native_turn_id IS NULL AND NEW.native_outcome IS NULL
      AND NEW.dispatch_phase IN ('not_sent','rejected') AND (NEW.native_effects_state='not_dispatched'
      OR (NEW.native_effects_state='settled' AND NEW.native_effects_reason IN ('workflow_input_withheld','native_turn_not_started')))
      THEN lead_delivery_state
    WHEN NEW.dispatch_phase='accepted' OR (NEW.dispatch_phase='ended' AND NEW.native_turn_id IS NOT NULL)
      THEN 'accepted'
    WHEN NEW.dispatch_phase IN ('possibly_sent','ended') OR NEW.failure_kind IN ('unknown_delivery','user_stopped')
      OR NEW.native_effects_state='unknown' OR NEW.status='completed' THEN 'unknown'
    ELSE lead_delivery_state END
  WHERE delivery_run_id=NEW.id AND session_id=NEW.session_id AND lead_delivery_state IN ('claimed','unknown');
  UPDATE result_deliveries SET lead_delivery_state=CASE WHEN revoked_at IS NULL THEN 'pending' ELSE 'superseded' END,delivery_run_id=NULL,delivery_intent_revision=NULL
  WHERE delivery_run_id=NEW.id AND (lead_delivery_state='claimed' OR
      (lead_delivery_state='unknown' AND (NEW.dispatch_phase='rejected' OR NEW.native_effects_reason='native_turn_not_started'
       OR (NEW.dispatch_phase='not_sent' AND NEW.native_effects_state='not_dispatched'
           AND NEW.native_effects_reason='stopped_before_native_dispatch'))))
    AND NEW.status IN ('failed','interrupted') AND coalesce(NEW.failure_kind,'')<>'unknown_delivery'
    AND NEW.native_turn_id IS NULL AND NEW.native_outcome IS NULL AND NEW.dispatch_phase IN ('not_sent','rejected')
    AND (NEW.native_effects_state='not_dispatched' OR (NEW.native_effects_state='settled'
      AND NEW.native_effects_reason IN ('workflow_input_withheld','native_turn_not_started')));
END;
--> statement-breakpoint
CREATE TRIGGER release_unsent_user_results AFTER UPDATE OF lead_delivery_state ON result_deliveries
WHEN NEW.lead_delivery_state='pending' AND NEW.revoked_at IS NULL AND OLD.lead_delivery_state IN ('claimed','unknown')
 AND EXISTS(SELECT 1 FROM agent_runs WHERE id=OLD.delivery_run_id AND run_purpose='ordinary')
BEGIN
  UPDATE role_delegations SET resume_claimed_at=NULL WHERE id=OLD.task_id AND resume_lead_run_id IS NULL;
  UPDATE incremental_triages SET lead_run_id=NULL WHERE session_id=OLD.session_id AND lead_run_id=OLD.delivery_run_id;
END;
--> statement-breakpoint
-- An unsent interim update folds back into final synthesis without another automatic wake.
CREATE TRIGGER release_unsent_triage_escalation
AFTER UPDATE OF status,dispatch_phase,native_effects_state,native_effects_reason ON agent_runs
WHEN NEW.run_purpose='ordinary' AND NEW.status IN ('failed','interrupted')
 AND coalesce(NEW.failure_kind,'')<>'unknown_delivery' AND NEW.native_turn_id IS NULL AND NEW.native_outcome IS NULL AND NEW.dispatch_phase IN ('not_sent','rejected')
 AND (NEW.native_effects_state='not_dispatched' OR (NEW.native_effects_state='settled'
      AND NEW.native_effects_reason IN ('workflow_input_withheld','native_turn_not_started')))
 AND EXISTS(SELECT 1 FROM agent_event_journal WHERE run_id=NEW.id AND event_type='delegation.triage_escalation')
BEGIN
  UPDATE incremental_triages SET lead_run_id=NULL, phase='waiting'
    WHERE session_id=NEW.session_id AND lead_run_id=NEW.id AND phase='escalated';
END;
