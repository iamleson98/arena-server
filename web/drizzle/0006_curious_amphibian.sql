CREATE TABLE `admin_enrol_code` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `admin_enrol_code_codeHash_unique` ON `admin_enrol_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `admin_enrol_code_user_idx` ON `admin_enrol_code` (`user_id`);--> statement-breakpoint
CREATE TABLE `admin_totp` (
	`user_id` text PRIMARY KEY NOT NULL,
	`secret_enc` text NOT NULL,
	`last_step` integer DEFAULT 0 NOT NULL,
	`failed_count` integer DEFAULT 0 NOT NULL,
	`locked_until` integer,
	`enrolled_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
