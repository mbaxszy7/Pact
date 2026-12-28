-- Unbound preparations cannot survive the restart. Keep all bound recovery evidence.
DELETE FROM workspace_write_leases WHERE run_id IS NULL;
--> statement-breakpoint
-- The old checkout index allowed one Session to hold several checkouts.
-- Keep the newest active token, breaking timestamp ties by insertion order.
WITH RECURSIVE ranked AS (
  SELECT rowid AS lease_row, token, row_number() OVER (
    PARTITION BY session_id ORDER BY created_at DESC, rowid DESC
  ) AS position
  FROM workspace_write_leases
  WHERE prior_run_id IS NULL AND substr(token,1,7)<>'legacy:'
), retired(lease_row, new_token) AS (
  SELECT lease_row, 'legacy:' || token FROM ranked WHERE position>1
  UNION ALL
  -- An older recovery row may already own the prefixed token.
  SELECT lease_row, 'legacy:' || new_token FROM retired
  JOIN workspace_write_leases existing ON existing.token=retired.new_token
)
UPDATE workspace_write_leases SET token=retired.new_token FROM retired
WHERE workspace_write_leases.rowid=retired.lease_row
  AND NOT EXISTS (SELECT 1 FROM workspace_write_leases existing WHERE existing.token=retired.new_token);
--> statement-breakpoint
DROP INDEX `workspace_write_leases_checkout_id_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_write_leases_session_id_unique` ON `workspace_write_leases` (`session_id`) WHERE "workspace_write_leases"."prior_run_id" IS NULL AND substr("workspace_write_leases"."token",1,7)<>'legacy:';
