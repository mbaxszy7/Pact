ALTER TABLE agent_runs ADD code_trail_json text;--> statement-breakpoint
CREATE INDEX anchored_comments_code_trail_idx ON anchored_comments
  (session_id, json_extract(anchor_json, '$.trail.trailId'), position)
  WHERE sent_with_message_id IS NOT NULL AND json_extract(anchor_json, '$.trail.trailId') IS NOT NULL;--> statement-breakpoint
CREATE INDEX agent_runs_code_trail_idx ON agent_runs
  (session_id, json_extract(code_trail_json, '$.trailId'))
  WHERE code_trail_json IS NOT NULL AND json_valid(code_trail_json);
