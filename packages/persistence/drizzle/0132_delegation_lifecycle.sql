CREATE TABLE `delegation_role_snapshots` (
	`session_id` text NOT NULL,
	`role_id` text NOT NULL,
	`revision` integer NOT NULL,
	`role_json` text NOT NULL,
	PRIMARY KEY(`session_id`, `role_id`, `revision`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `role_delegations_resume_ordinal_idx` ON `role_delegations` (`resume_lead_run_id`,`turn_sequence_ordinal`) WHERE "role_delegations"."resume_lead_run_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `role_delegations_active_role_revision_idx` ON `role_delegations` (`session_id`,`target_role_id`,`target_role_revision`) WHERE "role_delegations"."status" IN ('queued_on_turn','approved','awaiting_approval','running');
--> statement-breakpoint
CREATE INDEX `role_delegations_executable_idx` ON `role_delegations` (`created_at`,`id`) WHERE ("role_delegations"."status" IN ('queued_on_turn','approved','running') OR ("role_delegations"."status" IN ('completed','declined','failed') AND "role_delegations"."resume_claimed_at" IS NULL));
--> statement-breakpoint
-- Keep the original decision evidence. A removed read quota never authorizes a
-- new run or a write-limit override. Startup reconciles paused workflow anchors.
WITH legacy AS (
  SELECT d.session_id, d.id, d.parent_run_id, d.status,
    row_number() OVER (PARTITION BY d.session_id ORDER BY d.created_at, d.id) AS ordinal,
    coalesce((SELECT max(e.sequence) FROM agent_event_journal e WHERE e.session_id=d.session_id), -1) AS last_sequence
  FROM role_delegations d WHERE d.approval_kind='limit_read_only'
)
INSERT INTO agent_event_journal(session_id,sequence,run_id,event_type,payload,created_at)
SELECT session_id,last_sequence+ordinal,parent_run_id,'delegation.read_quota_retired',
  json_object('delegationId',id,'previousStatus',status,'approvalKind','limit_read_only'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM legacy;
--> statement-breakpoint
UPDATE role_delegations
SET status='cancelled', decline_reason='application_restarted',
    resume_claimed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE approval_kind='limit_read_only' AND status='awaiting_approval' AND clarification_json IS NULL;
--> statement-breakpoint
UPDATE role_delegations SET approval_kind=NULL WHERE approval_kind='limit_read_only';
--> statement-breakpoint
CREATE TRIGGER delegation_snapshot_settle AFTER UPDATE OF status ON role_delegations
WHEN OLD.status IN ('queued_on_turn','approved','awaiting_approval','running') AND NEW.status NOT IN ('queued_on_turn','approved','awaiting_approval','running')
BEGIN
  DELETE FROM delegation_role_snapshots
  WHERE session_id = OLD.session_id AND role_id = OLD.target_role_id AND revision = OLD.target_role_revision
    AND NOT EXISTS (
      SELECT 1 FROM role_delegations
      WHERE session_id = OLD.session_id AND target_role_id = OLD.target_role_id
        AND target_role_revision = OLD.target_role_revision
        AND status IN ('queued_on_turn','approved','awaiting_approval','running')
    );
END;
--> statement-breakpoint
CREATE TRIGGER delegation_snapshot_delete AFTER DELETE ON role_delegations
WHEN OLD.status IN ('queued_on_turn','approved','awaiting_approval','running')
BEGIN
  DELETE FROM delegation_role_snapshots
  WHERE session_id = OLD.session_id AND role_id = OLD.target_role_id AND revision = OLD.target_role_revision
    AND NOT EXISTS (
      SELECT 1 FROM role_delegations
      WHERE session_id = OLD.session_id AND target_role_id = OLD.target_role_id
        AND target_role_revision = OLD.target_role_revision
        AND status IN ('queued_on_turn','approved','awaiting_approval','running')
    );
END;
