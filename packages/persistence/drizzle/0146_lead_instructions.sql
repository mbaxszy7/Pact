ALTER TABLE `default_session_settings` ADD `lead_instructions` text DEFAULT '' NOT NULL CHECK(octet_length(lead_instructions) <= 16384);--> statement-breakpoint
ALTER TABLE `project_session_defaults` ADD `lead_instructions` text DEFAULT '' NOT NULL CHECK(octet_length(lead_instructions) <= 16384);--> statement-breakpoint
ALTER TABLE `session_settings_revisions` ADD `lead_instructions` text DEFAULT '' NOT NULL CHECK(octet_length(lead_instructions) <= 16384);--> statement-breakpoint
ALTER TABLE `native_agent_contexts` ADD `delivered_instructions_sha256` text;
