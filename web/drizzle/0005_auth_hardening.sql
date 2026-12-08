ALTER TABLE `session` ADD `admin_active_at` integer;--> statement-breakpoint
CREATE INDEX `oauth_state_expires_idx` ON `oauth_state` (`expires_at`);