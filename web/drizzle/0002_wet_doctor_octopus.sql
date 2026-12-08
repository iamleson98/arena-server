CREATE TABLE `season_invite` (
	`id` text PRIMARY KEY NOT NULL,
	`season_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`max_uses` integer,
	`uses` integer DEFAULT 0 NOT NULL,
	`expires_at` integer,
	`revoked_at` integer,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "season_invite_uses_check" CHECK(uses >= 0 AND (max_uses IS NULL OR uses <= max_uses))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `season_invite_codeHash_unique` ON `season_invite` (`code_hash`);--> statement-breakpoint
CREATE INDEX `season_invite_season_idx` ON `season_invite` (`season_id`);--> statement-breakpoint
CREATE TABLE `season_live` (
	`season_id` text PRIMARY KEY NOT NULL,
	`payload` text NOT NULL,
	`computed_at` integer NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `team_member` (
	`team_id` text NOT NULL,
	`user_id` text NOT NULL,
	`joined_at` integer NOT NULL,
	`left_at` integer,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`team_id`, `user_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`lichess_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `team_member_active_idx` ON `team_member` (`team_id`,`user_id`) WHERE left_at IS NULL;--> statement-breakpoint
CREATE INDEX `team_member_user_idx` ON `team_member` (`user_id`);--> statement-breakpoint
DROP INDEX `trophy_season_rank_active`;--> statement-breakpoint
ALTER TABLE `trophy` ADD `shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `trophy_season_rank_active` ON `trophy` (`season_id`,`rank`) WHERE revoked_at IS NULL AND shared = 0;--> statement-breakpoint
ALTER TABLE `season` ADD `registration` text DEFAULT 'open' NOT NULL CONSTRAINT "season_registration_check" CHECK(registration IN ('open', 'approval', 'invite_only'));--> statement-breakpoint
ALTER TABLE `season_participant` ADD `invite_id` text REFERENCES season_invite(id);--> statement-breakpoint
ALTER TABLE `tournament` ADD `perf` text;--> statement-breakpoint
ALTER TABLE `tournament` ADD `bracket_cap` integer;--> statement-breakpoint
ALTER TABLE `tournament` ADD `field_size` integer;--> statement-breakpoint
ALTER TABLE `tournament` DROP COLUMN `multiplier`;--> statement-breakpoint
ALTER TABLE `tournament_game` ADD `evals` text;--> statement-breakpoint
ALTER TABLE `tournament_result` ADD `games_played` integer;--> statement-breakpoint
ALTER TABLE `tournament_result` ADD `tie_break` real;--> statement-breakpoint
ALTER TABLE `tournament_result` ADD `absent` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `user` ADD `ratings` text;--> statement-breakpoint
ALTER TABLE `user` ADD `ratings_synced_at` integer;