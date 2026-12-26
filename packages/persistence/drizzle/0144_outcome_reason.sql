ALTER TABLE `role_delegations` ADD `outcome_reason` text;
--> statement-breakpoint
DROP TRIGGER result_delivery_settle;
--> statement-breakpoint
CREATE TRIGGER result_delivery_settle
AFTER UPDATE OF status, result_summary, outcome_kind, outcome_code, outcome_reason ON role_delegations
WHEN NEW.status IN ('completed','failed','declined','cancelled') AND (
  OLD.status<>NEW.status OR OLD.result_summary IS NOT NEW.result_summary
  OR OLD.outcome_kind IS NOT NEW.outcome_kind OR OLD.outcome_code IS NOT NEW.outcome_code
  -- A reason-only correction can revise a pending result. Keep any existing receipt or claim.
  OR (OLD.outcome_reason IS NOT NEW.outcome_reason AND
    (SELECT lead_delivery_state FROM result_deliveries WHERE task_id=NEW.id
     ORDER BY result_revision DESC LIMIT 1)='pending')
)
BEGIN
  UPDATE result_deliveries SET lead_delivery_state='superseded'
    WHERE task_id=NEW.id AND lead_delivery_state='pending';
  INSERT INTO result_deliveries(session_id,task_id,origin_run_id,intent_revision,result_revision,lead_delivery_state)
  VALUES(NEW.session_id, NEW.id, NEW.parent_run_id, NEW.intent_revision,
    coalesce((SELECT max(result_revision) FROM result_deliveries WHERE task_id=NEW.id),0)+1,
    CASE WHEN NEW.status='cancelled' OR (NEW.resume_claimed_at IS NOT NULL AND NEW.resume_failed_at IS NULL)
      THEN 'superseded' ELSE 'pending' END);
END;
