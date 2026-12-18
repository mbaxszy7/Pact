-- Preserve rowids, foreign keys and delegation lifecycle triggers in place (SQLite 3.53).
-- Before explicit modes, turns received incremental context. Preserve all recorded modes.
UPDATE agent_runs AS r SET context_mode = CASE
  WHEN r.resume_from_run_id IS NOT NULL THEN 'clean_brief'
  WHEN r.role_id <> 'lead' AND r.delegation_id IS NOT NULL THEN coalesce(
    (SELECT d.context_mode FROM role_delegations d WHERE d.id=r.delegation_id AND d.specialist_run_id=r.id),
    'incremental_handoff')
  WHEN r.role_capability='read_only' AND r.role_id <> 'lead' AND EXISTS (
    SELECT 1 FROM conversation_messages m WHERE m.id=r.user_message_id AND m.context_mode='clean_brief'
  ) THEN 'clean_brief'
  ELSE 'incremental_handoff' END
WHERE r.context_mode IS NULL;
--> statement-breakpoint
ALTER TABLE agent_runs ALTER COLUMN context_mode SET NOT NULL;
--> statement-breakpoint
UPDATE role_delegations AS d SET context_mode=coalesce(
  (SELECT r.context_mode FROM agent_runs r WHERE r.id=d.specialist_run_id),
  CASE WHEN d.resume_from_delegation_id IS NOT NULL OR d.resume_from_run_id IS NOT NULL THEN 'clean_brief'
       ELSE 'incremental_handoff' END)
WHERE d.context_mode IS NULL;
--> statement-breakpoint
ALTER TABLE role_delegations ALTER COLUMN context_mode SET NOT NULL;
--> statement-breakpoint
ALTER TABLE role_delegations ADD COLUMN outcome_code TEXT;
--> statement-breakpoint
-- A prior approval cannot authorize a new delivery scope. Never cancel a dispatched or uncertain Run.
UPDATE role_delegations AS d SET status='cancelled',decline_reason='application_restarted',
  resume_claimed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE status IN ('queued_on_turn','awaiting_approval','approved') AND specialist_run_id IS NULL
  AND (capability='write' OR context_mode<>'clean_brief' OR EXISTS (
    SELECT 1 FROM workflow_turns w WHERE w.run_id=d.parent_run_id))
  AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.delegation_id=d.id AND r.role_id<>'lead');
--> statement-breakpoint
UPDATE collaboration_inputs SET metadata_json=CASE
  WHEN json_extract(metadata_json,'$.contextMode')='clean_brief' AND json_extract(metadata_json,'$.resumeFromRunId') IS NULL
    THEN json_set(json_remove(metadata_json,'$.contextMode'),'$.independentReview',json('true'))
  ELSE json_remove(metadata_json,'$.contextMode') END
WHERE json_valid(metadata_json) AND json_type(metadata_json,'$.contextMode') IS NOT NULL;
--> statement-breakpoint
UPDATE agent_runs AS r SET native_thread_persisted=0
WHERE r.native_thread_persisted=1 AND r.role_capability='read_only' AND r.role_id<>'lead'
  AND EXISTS (SELECT 1 FROM role_delegations d JOIN workflow_turns w ON w.run_id=d.parent_run_id
              WHERE d.id=r.delegation_id AND d.session_id=r.session_id);
--> statement-breakpoint
DELETE FROM search_backfill_state WHERE source_kind='assistant_display';
--> statement-breakpoint
ALTER TABLE native_agent_contexts ADD COLUMN occupied_from_generation INTEGER;
