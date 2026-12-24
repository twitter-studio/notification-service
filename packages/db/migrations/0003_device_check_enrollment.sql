PRAGMA defer_foreign_keys = on;--> statement-breakpoint
CREATE TABLE `__new_installations` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`public_key` text NOT NULL,
	`attestation_state` text DEFAULT 'pending' NOT NULL,
	`created_at` integer DEFAULT (CAST(strftime('%s', 'now') AS INTEGER) * 1000) NOT NULL,
	`revoked_at` integer,
	`last_used_at` integer DEFAULT (CAST(strftime('%s', 'now') AS INTEGER) * 1000) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `notification_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "installations_attestation_state" CHECK("__new_installations"."attestation_state" IN ('pending', 'verified', 'device_check'))
);
--> statement-breakpoint
INSERT INTO `__new_installations`("id", "account_id", "public_key", "attestation_state", "created_at", "revoked_at", "last_used_at") SELECT "id", "account_id", "public_key", "attestation_state", "created_at", "revoked_at", "last_used_at" FROM `installations`;--> statement-breakpoint
DROP TABLE `installations`;--> statement-breakpoint
ALTER TABLE `__new_installations` RENAME TO `installations`;--> statement-breakpoint
CREATE UNIQUE INDEX `installations_public_key_unique` ON `installations` (`public_key`);--> statement-breakpoint
CREATE INDEX `idx_installations_account` ON `installations` (`account_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `installations_one_active_per_account` ON `installations` (`account_id`) WHERE "installations"."revoked_at" IS NULL;--> statement-breakpoint
PRAGMA defer_foreign_keys = off;
