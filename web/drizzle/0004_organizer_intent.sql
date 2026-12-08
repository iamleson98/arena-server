CREATE TABLE `organizer_intent` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`season_id` text,
	`dedupe_key` text NOT NULL,
	`payload` text NOT NULL,
	`marker` text,
	`status` text DEFAULT 'planned' NOT NULL,
	`lichess_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`created_by` text NOT NULL,
	FOREIGN KEY (`season_id`) REFERENCES `season`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "organizer_intent_kind_check" CHECK(kind IN ('create_arena', 'create_swiss', 'update_allowlist', 'terminate', 'accept_request', 'decline_request', 'kick_member')),
	CONSTRAINT "organizer_intent_status_check" CHECK(status IN ('planned', 'sent', 'confirmed', 'failed', 'abandoned'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organizer_intent_marker_unique` ON `organizer_intent` (`marker`);--> statement-breakpoint
CREATE UNIQUE INDEX `organizer_intent_dedupe` ON `organizer_intent` (`kind`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `organizer_intent_status_idx` ON `organizer_intent` (`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `organizer_intent_lichess_idx` ON `organizer_intent` (`lichess_id`);