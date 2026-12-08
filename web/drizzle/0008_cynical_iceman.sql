ALTER TABLE `sponsor` ADD `amount` integer;--> statement-breakpoint
ALTER TABLE `sponsor` ADD `currency` text DEFAULT 'VND' NOT NULL;--> statement-breakpoint
ALTER TABLE `sponsor` ADD `show_amount` integer DEFAULT false NOT NULL;