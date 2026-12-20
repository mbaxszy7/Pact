ALTER TABLE role_delegations ADD COLUMN decline_code TEXT;
--> statement-breakpoint
-- Decode only known historical codes. Preserve arbitrary diagnostic detail verbatim.
UPDATE role_delegations SET decline_code = decline_reason, decline_reason = NULL
WHERE decline_reason IN (
  'role_cli_unavailable',
  'prep_timeout',
  'handoff_failed',
  'dispatch_failed',
  'user_declined',
  'user_skipped_queued',
  'user_stopped',
  'user_stopped_session',
  'user_stopped_specialist',
  'user_stopped_role',
  'native_binding_rebuilt',
  'parent_background_stopped',
  'authorization_revoked',
  'superseded_by_user_input',
  'superseded_by_plan_submission',
  'superseded_by_plan_capture_failure',
  'role_definition_changed',
  'role_retired',
  'lead_turn_not_completed',
  'turn_superseded',
  'application_restarted',
  'pact_restarted',
  'write_role_forbidden_in_plan',
  'git_required_for_write',
  'worktree_unavailable',
  'concurrent_write_conflict',
  'workspace_archived',
  'workspace_changes_record_failed',
  'workspace_record_failed',
  'background_effects_uncertain',
  'background_work_active',
  'background_work_unconfirmed',
  'native_recovery_required',
  'loop_breaker_paused',
  'specialist_tail_unavailable',
  'specialist_execution_failed',
  'windows_codex_sandbox_blocked',
  'execution_stopped',
  'automatic_delivery_prep_failed',
  'transient_transport',
  'agent_process_crash',
  'authentication_required',
  'quota_or_rate_limit',
  'runtime_incompatible',
  'native_session_occupied',
  'protocol_error',
  'response_too_large',
  'permission_blocked',
  'unknown_delivery',
  'context_resume_failed',
  'context_limit'
);
--> statement-breakpoint
UPDATE role_delegations
SET decline_code = substr(decline_reason, 1, instr(decline_reason, ':') - 1),
    decline_reason = nullif(substr(decline_reason, instr(decline_reason, ':') + 2), '')
WHERE decline_reason GLOB 'role_cli_unavailable: *'
   OR decline_reason GLOB 'handoff_failed: *'
   OR decline_reason GLOB 'prep_timeout: *';
--> statement-breakpoint
UPDATE role_delegations
SET decline_code = 'user_stopped', decline_reason = NULL
WHERE decline_code IS NULL AND decline_reason = 'Stopped by user';
