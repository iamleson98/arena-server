CREATE TABLE `announcement` (
	`id` text PRIMARY KEY NOT NULL,
	`text_vi` text NOT NULL,
	`text_en` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer,
	`author_id` text NOT NULL,
	`outbox_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`outbox_id`) REFERENCES `outbox`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `appeal` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`text` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`deadline_at` integer NOT NULL,
	`decision` text,
	`decided_by` text,
	`decided_at` integer,
	`reply` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "appeal_status_check" CHECK(status IN ('open', 'accepted', 'rejected', 'withdrawn'))
);
--> statement-breakpoint
CREATE INDEX `appeal_season_idx` ON `appeal` (`season_id`,`status`);--> statement-breakpoint
CREATE TABLE `audit_log` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`target` text,
	`payload` text NOT NULL,
	`prev_hash` text NOT NULL,
	`hash` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `audit_log_hash_unique` ON `audit_log` (`hash`);--> statement-breakpoint
CREATE INDEX `audit_log_action_idx` ON `audit_log` (`action`,`at`);--> statement-breakpoint
CREATE TABLE `evidence_snapshot` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`frozen_at` integer NOT NULL,
	`payload` text NOT NULL,
	`purge_after` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `evidence_snapshot_season_idx` ON `evidence_snapshot` (`season_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `flag_report` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`note` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `flag_report_season_idx` ON `flag_report` (`season_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `lichess_snapshot` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`ref_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`body` text NOT NULL,
	`fetched_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lichess_snapshot_unique` ON `lichess_snapshot` (`kind`,`ref_id`,`payload_hash`);--> statement-breakpoint
CREATE TABLE `oauth_state` (
	`state` text PRIMARY KEY NOT NULL,
	`verifier` text NOT NULL,
	`redirect_to` text DEFAULT '/' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer
);
--> statement-breakpoint
CREATE TABLE `organizer_token` (
	`id` text PRIMARY KEY NOT NULL,
	`lichess_id` text NOT NULL,
	`ciphertext` text NOT NULL,
	`iv` text NOT NULL,
	`scopes` text NOT NULL,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE TABLE `outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`processed_at` integer,
	CONSTRAINT "outbox_status_check" CHECK(status IN ('pending', 'done', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbox_dedupeKey_unique` ON `outbox` (`dedupe_key`);--> statement-breakpoint
CREATE INDEX `outbox_due_idx` ON `outbox` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE TABLE `podium_watch` (
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`rank` integer NOT NULL,
	`next_check_at` integer NOT NULL,
	`watch_until` integer NOT NULL,
	`last_flag_state` text,
	PRIMARY KEY(`season_id`, `user_id`),
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `podium_watch_next_idx` ON `podium_watch` (`next_check_at`);--> statement-breakpoint
CREATE TABLE `rating_history_snapshot` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`perf` text NOT NULL,
	`peak_rating` integer NOT NULL,
	`source_hash` text NOT NULL,
	`fetched_at` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rating_history_snapshot_unique` ON `rating_history_snapshot` (`season_id`,`user_id`,`perf`);--> statement-breakpoint
CREATE TABLE `rules_version` (
	`version` text PRIMARY KEY NOT NULL,
	`text_vi` text NOT NULL,
	`text_en` text NOT NULL,
	`changelog` text DEFAULT '' NOT NULL,
	`effective_at` integer NOT NULL,
	`material` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `season` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`perfs` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`status` text DEFAULT 'scheduled' NOT NULL,
	`frozen_at` integer,
	`review_ends_at` integer,
	`config` text NOT NULL,
	`rules_version` text,
	`team_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`rules_version`) REFERENCES `rules_version`(`version`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "season_status_check" CHECK(status IN ('scheduled', 'live', 'closing', 'review', 'final')),
	CONSTRAINT "season_window_check" CHECK(ends_at > starts_at)
);
--> statement-breakpoint
CREATE TABLE `season_participant` (
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`joined_at` integer NOT NULL,
	`rules_version_accepted` text,
	`rules_accepted_at` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`reason` text,
	PRIMARY KEY(`season_id`, `user_id`),
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rules_version_accepted`) REFERENCES `rules_version`(`version`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "season_participant_status_check" CHECK(status IN ('pending', 'active', 'removed', 'dq'))
);
--> statement-breakpoint
CREATE TABLE `season_standing` (
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`points` real NOT NULL,
	`breakdown` text NOT NULL,
	`rank` integer NOT NULL,
	`computed_at` integer NOT NULL,
	PRIMARY KEY(`season_id`, `user_id`),
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `season_standing_rank_idx` ON `season_standing` (`season_id`,`rank`);--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`ip_hash` text,
	`user_agent` text,
	`admin_verified_until` integer,
	`session_net_hash` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `session_user_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE INDEX `session_expires_idx` ON `session` (`expires_at`);--> statement-breakpoint
CREATE TABLE `sponsor` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`tier` text NOT NULL,
	`blurb_vi` text DEFAULT '' NOT NULL,
	`blurb_en` text DEFAULT '' NOT NULL,
	`media_hash` text,
	`media_ext` text,
	`link_url` text NOT NULL,
	`starts_at` integer,
	`ends_at` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT "sponsor_tier_check" CHECK(tier IN ('title', 'gold', 'silver', 'bronze'))
);
--> statement-breakpoint
CREATE TABLE `sponsor_stat` (
	`sponsor_id` text NOT NULL,
	`day` text NOT NULL,
	`clicks` integer DEFAULT 0 NOT NULL,
	`impressions` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`sponsor_id`, `day`),
	FOREIGN KEY (`sponsor_id`) REFERENCES `sponsor`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `sync_job` (
	`name` text PRIMARY KEY NOT NULL,
	`cadence_ms` integer NOT NULL,
	`next_run_at` integer NOT NULL,
	`enabled` integer DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE `sync_run` (
	`id` text PRIMARY KEY NOT NULL,
	`job_name` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`status` text NOT NULL,
	`duration_ms` integer,
	`items` integer DEFAULT 0 NOT NULL,
	`failed_items` integer DEFAULT 0 NOT NULL,
	`error` text,
	`paused_ms` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "sync_run_status_check" CHECK(status IN ('running', 'ok', 'failed', 'paused'))
);
--> statement-breakpoint
CREATE INDEX `sync_run_job_idx` ON `sync_run` (`job_name`,`started_at`);--> statement-breakpoint
CREATE TABLE `sync_state` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tournament` (
	`id` text PRIMARY KEY NOT NULL,
	`lichess_id` text NOT NULL,
	`kind` text NOT NULL,
	`season_id` text,
	`name` text NOT NULL,
	`clock` text NOT NULL,
	`starts_at` integer NOT NULL,
	`minutes` integer,
	`rounds` integer,
	`status` text NOT NULL,
	`finished_at` integer,
	`conditions` text,
	`created_by_portal` integer DEFAULT false NOT NULL,
	`marker` text,
	`multiplier` real DEFAULT 1 NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "tournament_kind_check" CHECK(kind IN ('arena', 'swiss'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tournament_lichessId_unique` ON `tournament` (`lichess_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `tournament_marker_unique` ON `tournament` (`marker`);--> statement-breakpoint
CREATE INDEX `tournament_season_idx` ON `tournament` (`season_id`,`starts_at`);--> statement-breakpoint
CREATE TABLE `tournament_game` (
	`id` text PRIMARY KEY NOT NULL,
	`tournament_id` text NOT NULL,
	`white_id` text NOT NULL,
	`black_id` text NOT NULL,
	`result` text NOT NULL,
	`clocks` text,
	`accuracy` text,
	`fetched_at` integer NOT NULL,
	FOREIGN KEY (`tournament_id`) REFERENCES `tournament`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tournament_game_tournament_idx` ON `tournament_game` (`tournament_id`);--> statement-breakpoint
CREATE TABLE `tournament_result` (
	`tournament_id` text NOT NULL,
	`user_id` text NOT NULL,
	`lichess_rank` integer NOT NULL,
	`score` real DEFAULT 0 NOT NULL,
	`points` real,
	`performance` integer,
	`rating` integer,
	`fetched_at` integer NOT NULL,
	`final` integer DEFAULT false NOT NULL,
	`rules_version` text,
	`void_reason` text,
	PRIMARY KEY(`tournament_id`, `user_id`),
	FOREIGN KEY (`tournament_id`) REFERENCES `tournament`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rules_version`) REFERENCES `rules_version`(`version`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tournament_result_user_idx` ON `tournament_result` (`user_id`);--> statement-breakpoint
CREATE TABLE `trophy` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`user_id` text NOT NULL,
	`rank` integer NOT NULL,
	`awarded_at` integer NOT NULL,
	`revoked_at` integer,
	`reason` text,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "trophy_rank_check" CHECK(rank BETWEEN 1 AND 3)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `trophy_season_rank_active` ON `trophy` (`season_id`,`rank`) WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `trophy_season_user_active` ON `trophy` (`season_id`,`user_id`) WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE TABLE `user` (
	`lichess_id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`title` text,
	`created_at_lichess` integer,
	`disabled` integer DEFAULT false NOT NULL,
	`tos_violation` integer DEFAULT false NOT NULL,
	`last_profile_sync_at` integer,
	`roles` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL
);
