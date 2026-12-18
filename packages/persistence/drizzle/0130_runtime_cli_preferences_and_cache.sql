CREATE TABLE `runtime_cli_preferences` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "runtime_cli_preferences_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "runtime_cli_preferences_enabled_check" CHECK(enabled IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `runtime_cli_readiness_cache` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`executable_path` text,
	`version` text,
	`agent_info_version` text,
	`acp_version` text,
	`fingerprint_json` text,
	`detail_code` text,
	`detail_params_json` text,
	`checked_at` text NOT NULL,
	CONSTRAINT "runtime_cli_readiness_cache_agent_check" CHECK(agent_id IN ('claude', 'codex', 'agy')),
	CONSTRAINT "runtime_cli_readiness_cache_state_check" CHECK(state IN ('ready', 'missing', 'unsupported_version', 'authentication_required', 'startup_failed', 'cannot_verify'))
);
