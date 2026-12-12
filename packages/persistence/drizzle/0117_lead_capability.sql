ALTER TABLE `default_session_settings` ADD `lead_capability` text DEFAULT 'write' NOT NULL CHECK(lead_capability IN ('read_only', 'write'));--> statement-breakpoint
ALTER TABLE `session_settings_revisions` ADD `lead_capability` text DEFAULT 'write' NOT NULL CHECK(lead_capability IN ('read_only', 'write'));
