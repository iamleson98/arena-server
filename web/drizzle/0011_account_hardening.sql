-- Account hardening after the security review of the accounts code. A player under 18 names a
-- parent or guardian, who confirms consent from an emailed link (`guardian_*` replaces the
-- self-ticked `guardian_consent`; accounts were wiped in 0010, so nothing is carried over); a
-- session remembers when its password was last entered again (`reauth_at`, needed to link
-- Google); identities are looked up by email (a verified address belongs to one account only).
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_account_token` (
	`id` text PRIMARY KEY NOT NULL,
	`purpose` text NOT NULL,
	`user_id` integer,
	`email` text NOT NULL,
	`subject` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "account_token_purpose_check" CHECK(purpose IN ('signup', 'google_signup', 'change_email', 'reset_password', 'guardian_consent'))
);
--> statement-breakpoint
INSERT INTO `__new_account_token`("id", "purpose", "user_id", "email", "subject", "created_at", "expires_at", "used_at") SELECT "id", "purpose", "user_id", "email", "subject", "created_at", "expires_at", "used_at" FROM `account_token`;--> statement-breakpoint
DROP TABLE `account_token`;--> statement-breakpoint
ALTER TABLE `__new_account_token` RENAME TO `account_token`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `account_token_expires_idx` ON `account_token` (`expires_at`);--> statement-breakpoint
CREATE INDEX `account_token_user_idx` ON `account_token` (`user_id`,`purpose`);--> statement-breakpoint
ALTER TABLE `session` ADD `reauth_at` integer;--> statement-breakpoint
ALTER TABLE `user` ADD `guardian_name` text;--> statement-breakpoint
ALTER TABLE `user` ADD `guardian_email` text;--> statement-breakpoint
ALTER TABLE `user` ADD `guardian_consent_at` integer;--> statement-breakpoint
ALTER TABLE `user` ADD `guardian_consent_version` text;--> statement-breakpoint
ALTER TABLE `user` DROP COLUMN `guardian_consent`;--> statement-breakpoint
CREATE INDEX `identity_email_idx` ON `identity` (`email`);