-- Accounts of our own (D-13/D-14 of the platform plan): `user` is keyed by an integer id that is
-- never reused, sign-in goes through `identity` (Google or email + password). Lichess accounts
-- cannot be mapped onto the new ids, so every row that pointed at a Lichess user is removed first,
-- while the old foreign keys still match (the migrator runs in one transaction, where
-- `PRAGMA foreign_keys` cannot be switched off). The tables of the removed Lichess features
-- (organizer, team, rating history) go with them.
DELETE FROM `session`;--> statement-breakpoint
DELETE FROM `admin_totp`;--> statement-breakpoint
DELETE FROM `admin_enrol_code`;--> statement-breakpoint
DELETE FROM `appeal`;--> statement-breakpoint
DELETE FROM `evidence_snapshot`;--> statement-breakpoint
DELETE FROM `flag_report`;--> statement-breakpoint
DELETE FROM `podium_watch`;--> statement-breakpoint
DELETE FROM `season_standing`;--> statement-breakpoint
DELETE FROM `tournament_result`;--> statement-breakpoint
DELETE FROM `trophy`;--> statement-breakpoint
DELETE FROM `season_participant`;--> statement-breakpoint
DELETE FROM `team_member`;--> statement-breakpoint
DELETE FROM `rating_history_snapshot`;--> statement-breakpoint
DELETE FROM `oauth_state`;--> statement-breakpoint
DELETE FROM `user`;--> statement-breakpoint
DROP TABLE `organizer_intent`;--> statement-breakpoint
DROP TABLE `organizer_token`;--> statement-breakpoint
DROP TABLE `rating_history_snapshot`;--> statement-breakpoint
DROP TABLE `team_member`;--> statement-breakpoint
CREATE TABLE `__new_user` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`display_name` text NOT NULL,
	`name_key` text NOT NULL,
	`birth_date` text NOT NULL,
	`guardian_consent` integer DEFAULT false NOT NULL,
	`rules_version` text,
	`rules_accepted_at` integer NOT NULL,
	`disabled` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`rules_version`) REFERENCES `rules_version`(`version`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "user_id_range_check" CHECK(id BETWEEN 1 AND 9007199254740991)
);--> statement-breakpoint
DROP TABLE `user`;--> statement-breakpoint
ALTER TABLE `__new_user` RENAME TO `user`;--> statement-breakpoint
CREATE UNIQUE INDEX `user_nameKey_unique` ON `user` (`name_key`);--> statement-breakpoint
CREATE TABLE `__new_admin_totp` (
	`user_id` integer PRIMARY KEY NOT NULL,
	`secret_enc` text NOT NULL,
	`last_step` integer DEFAULT 0 NOT NULL,
	`failed_count` integer DEFAULT 0 NOT NULL,
	`locked_until` integer,
	`enrolled_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `admin_totp`;--> statement-breakpoint
ALTER TABLE `__new_admin_totp` RENAME TO `admin_totp`;--> statement-breakpoint
CREATE TABLE `__new_appeal` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`text` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`deadline_at` integer NOT NULL,
	`decision` text,
	`decided_by` text,
	`decided_at` integer,
	`reply` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "appeal_status_check" CHECK(status IN ('open', 'accepted', 'rejected', 'withdrawn'))
);--> statement-breakpoint
DROP TABLE `appeal`;--> statement-breakpoint
ALTER TABLE `__new_appeal` RENAME TO `appeal`;--> statement-breakpoint
CREATE INDEX `appeal_season_idx` ON `appeal` (`season_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `appeal_one_live` ON `appeal` (`season_id`,`user_id`) WHERE status <> 'withdrawn';--> statement-breakpoint
CREATE TABLE `__new_evidence_snapshot` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`frozen_at` integer NOT NULL,
	`payload` text NOT NULL,
	`purge_after` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `evidence_snapshot`;--> statement-breakpoint
ALTER TABLE `__new_evidence_snapshot` RENAME TO `evidence_snapshot`;--> statement-breakpoint
CREATE INDEX `evidence_snapshot_season_idx` ON `evidence_snapshot` (`season_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `__new_flag_report` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`note` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `flag_report`;--> statement-breakpoint
ALTER TABLE `__new_flag_report` RENAME TO `flag_report`;--> statement-breakpoint
CREATE INDEX `flag_report_season_idx` ON `flag_report` (`season_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `__new_podium_watch` (
	`season_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`rank` integer NOT NULL,
	`next_check_at` integer NOT NULL,
	`watch_until` integer NOT NULL,
	`last_flag_state` text,
	PRIMARY KEY(`season_id`, `user_id`),
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `podium_watch`;--> statement-breakpoint
ALTER TABLE `__new_podium_watch` RENAME TO `podium_watch`;--> statement-breakpoint
CREATE INDEX `podium_watch_next_idx` ON `podium_watch` (`next_check_at`);--> statement-breakpoint
CREATE TABLE `__new_season_participant` (
	`season_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`joined_at` integer NOT NULL,
	`rules_version_accepted` text,
	`rules_accepted_at` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`reason` text,
	`invite_id` text,
	PRIMARY KEY(`season_id`, `user_id`),
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rules_version_accepted`) REFERENCES `rules_version`(`version`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invite_id`) REFERENCES `season_invite`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "season_participant_status_check" CHECK(status IN ('pending', 'active', 'removed', 'dq'))
);--> statement-breakpoint
DROP TABLE `season_participant`;--> statement-breakpoint
ALTER TABLE `__new_season_participant` RENAME TO `season_participant`;--> statement-breakpoint
CREATE TABLE `__new_season_standing` (
	`season_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`points` real NOT NULL,
	`breakdown` text NOT NULL,
	`rank` integer NOT NULL,
	`computed_at` integer NOT NULL,
	PRIMARY KEY(`season_id`, `user_id`),
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `season_standing`;--> statement-breakpoint
ALTER TABLE `__new_season_standing` RENAME TO `season_standing`;--> statement-breakpoint
CREATE INDEX `season_standing_rank_idx` ON `season_standing` (`season_id`,`rank`);--> statement-breakpoint
CREATE TABLE `__new_session` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`ip_hash` text,
	`user_agent` text,
	`admin_verified_until` integer,
	`admin_active_at` integer,
	`session_net_hash` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `session`;--> statement-breakpoint
ALTER TABLE `__new_session` RENAME TO `session`;--> statement-breakpoint
CREATE INDEX `session_user_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE INDEX `session_expires_idx` ON `session` (`expires_at`);--> statement-breakpoint
CREATE TABLE `__new_tournament_result` (
	`tournament_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`lichess_rank` integer NOT NULL,
	`score` real DEFAULT 0 NOT NULL,
	`points` real,
	`performance` integer,
	`rating` integer,
	`fetched_at` integer NOT NULL,
	`final` integer DEFAULT false NOT NULL,
	`rules_version` text,
	`void_reason` text,
	`games_played` integer,
	`tie_break` real,
	`absent` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`tournament_id`, `user_id`),
	FOREIGN KEY (`tournament_id`) REFERENCES `tournament`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rules_version`) REFERENCES `rules_version`(`version`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `tournament_result`;--> statement-breakpoint
ALTER TABLE `__new_tournament_result` RENAME TO `tournament_result`;--> statement-breakpoint
CREATE INDEX `tournament_result_user_idx` ON `tournament_result` (`user_id`);--> statement-breakpoint
CREATE TABLE `__new_trophy` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` integer NOT NULL,
	`rank` integer NOT NULL,
	`awarded_at` integer NOT NULL,
	`revoked_at` integer,
	`reason` text,
	`shared` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "trophy_rank_check" CHECK(rank BETWEEN 1 AND 3)
);--> statement-breakpoint
DROP TABLE `trophy`;--> statement-breakpoint
ALTER TABLE `__new_trophy` RENAME TO `trophy`;--> statement-breakpoint
CREATE UNIQUE INDEX `trophy_season_rank_active` ON `trophy` (`season_id`,`rank`) WHERE revoked_at IS NULL AND shared = 0;--> statement-breakpoint
CREATE UNIQUE INDEX `trophy_season_user_active` ON `trophy` (`season_id`,`user_id`) WHERE revoked_at IS NULL;--> statement-breakpoint
-- dropping the old table dropped its triggers (0003): the shared-rank rule comes back
CREATE TRIGGER `trophy_shared_insert` BEFORE INSERT ON `trophy`
WHEN NEW.revoked_at IS NULL
BEGIN
	SELECT RAISE(ABORT, 'trophy: every holder of a shared rank must carry shared = 1')
	WHERE EXISTS (
		SELECT 1 FROM trophy
		WHERE season_id = NEW.season_id AND rank = NEW.rank AND revoked_at IS NULL
			AND shared <> NEW.shared
	);
END;--> statement-breakpoint
CREATE TRIGGER `trophy_shared_update` BEFORE UPDATE OF season_id, rank, shared, revoked_at ON `trophy`
WHEN NEW.revoked_at IS NULL
BEGIN
	SELECT RAISE(ABORT, 'trophy: every holder of a shared rank must carry shared = 1')
	WHERE EXISTS (
		SELECT 1 FROM trophy
		WHERE id <> NEW.id AND season_id = NEW.season_id AND rank = NEW.rank AND revoked_at IS NULL
			AND shared <> NEW.shared
	);
END;--> statement-breakpoint
CREATE TABLE `__new_admin_enrol_code` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` integer NOT NULL,
	`code_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
DROP TABLE `admin_enrol_code`;--> statement-breakpoint
ALTER TABLE `__new_admin_enrol_code` RENAME TO `admin_enrol_code`;--> statement-breakpoint
CREATE UNIQUE INDEX `admin_enrol_code_codeHash_unique` ON `admin_enrol_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `admin_enrol_code_user_idx` ON `admin_enrol_code` (`user_id`);--> statement-breakpoint
CREATE TABLE `__new_oauth_state` (
	`state` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`purpose` text NOT NULL,
	`verifier` text NOT NULL,
	`nonce_hash` text NOT NULL,
	`user_id` integer,
	`redirect_to` text DEFAULT '/' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "oauth_state_purpose_check" CHECK(purpose IN ('signin', 'link'))
);--> statement-breakpoint
DROP TABLE `oauth_state`;--> statement-breakpoint
ALTER TABLE `__new_oauth_state` RENAME TO `oauth_state`;--> statement-breakpoint
CREATE INDEX `oauth_state_expires_idx` ON `oauth_state` (`expires_at`);--> statement-breakpoint
ALTER TABLE `season` DROP COLUMN `team_id`;--> statement-breakpoint
CREATE TABLE `account_token` (
	`id` text PRIMARY KEY NOT NULL,
	`purpose` text NOT NULL,
	`user_id` integer,
	`email` text NOT NULL,
	`subject` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "account_token_purpose_check" CHECK(purpose IN ('signup', 'google_signup', 'change_email', 'reset_password'))
);--> statement-breakpoint
CREATE INDEX `account_token_expires_idx` ON `account_token` (`expires_at`);--> statement-breakpoint
CREATE INDEX `account_token_user_idx` ON `account_token` (`user_id`,`purpose`);--> statement-breakpoint
CREATE TABLE `identity` (
	`provider` text NOT NULL,
	`subject` text NOT NULL,
	`user_id` integer NOT NULL,
	`email` text,
	`email_verified_at` integer,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`provider`, `subject`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "identity_provider_check" CHECK(provider IN ('google', 'password'))
);--> statement-breakpoint
CREATE UNIQUE INDEX `identity_user_provider` ON `identity` (`user_id`,`provider`);--> statement-breakpoint
CREATE TABLE `password_credential` (
	`user_id` integer PRIMARY KEY NOT NULL,
	`hash` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);
