ALTER TABLE `season` ADD `standings_rev` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `appeal_one_live` ON `appeal` (`season_id`,`user_id`) WHERE status <> 'withdrawn';