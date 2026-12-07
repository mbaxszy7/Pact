CREATE TABLE `app_locale_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`preference` text DEFAULT 'system' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "app_locale_settings_singleton_check" CHECK(id = 1),
	CONSTRAINT "app_locale_settings_preference_check" CHECK(preference = 'system' OR (length(preference) BETWEEN 2 AND 35)),
	CONSTRAINT "app_locale_settings_revision_check" CHECK(revision >= 0)
);
--> statement-breakpoint
INSERT OR IGNORE INTO `app_locale_settings` (`id`, `preference`, `revision`, `updated_at`) VALUES (1, 'system', 0, '1970-01-01T00:00:00.000Z');
