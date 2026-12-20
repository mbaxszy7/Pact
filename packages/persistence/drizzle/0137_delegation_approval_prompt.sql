ALTER TABLE role_delegations ADD COLUMN approval_prompt_json TEXT;
--> statement-breakpoint
-- Older approvals prove only the original scope. A live risk must be confirmed separately.
UPDATE role_delegations
SET approval_prompt_json = json_patch(
  json_object(
    'promptId', lower(hex(randomblob(16))),
    'baseKind', CASE
      WHEN approval_kind IN ('limit_write', 'write_git_limit_exceeded', 'write_non_git_limit_exceeded') THEN 'limit_exceeded'
      WHEN approval_kind IN ('read_only_ask', 'write_git', 'write_non_git') THEN approval_kind
      WHEN capability = 'read_only' THEN 'read_only_ask'
      ELSE 'write_git'
    END
  ),
  CASE WHEN approval_kind IN ('write_non_git', 'write_non_git_limit_exceeded')
    THEN '{"noGitUndo":true}' ELSE '{}' END
)
WHERE (status = 'awaiting_approval' OR (status = 'approved' AND specialist_run_id IS NULL))
  AND coalesce(json_extract(clarification_json, '$.status'), '') NOT IN ('pending_user','pending_lead');
--> statement-breakpoint
ALTER TABLE role_delegations DROP COLUMN approval_kind;
