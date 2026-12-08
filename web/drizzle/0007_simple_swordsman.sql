ALTER TABLE `season_participant` ADD `band` text;--> statement-breakpoint
ALTER TABLE `season_participant` ADD `rating_at_join` integer;--> statement-breakpoint
ALTER TABLE `season_participant` ADD `rating_peak90` integer;--> statement-breakpoint
ALTER TABLE `sponsor` ADD `active` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `sponsor` ADD `sort_order` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sponsor` ADD `updated_at` integer DEFAULT 0 NOT NULL;