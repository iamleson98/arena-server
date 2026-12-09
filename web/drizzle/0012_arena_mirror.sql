-- The arena mirror (slice 2): archived games from arena's feed, each player's side of them
-- (game list and rating history), current ratings, the refresh queue, leaderboards and feed
-- rejects. `WITHOUT ROWID` is added by hand (drizzle cannot express it): these tables are
-- keyed by a composite primary key, so the rowid would only add a second B-tree.
CREATE TABLE `feed_reject` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`seq` integer,
	`game_id` text,
	`reason` text NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `game` (
	`id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`white_id` integer NOT NULL,
	`black_id` integer NOT NULL,
	`init_cs` integer NOT NULL,
	`inc_cs` integer NOT NULL,
	`rated` integer NOT NULL,
	`perf` integer NOT NULL,
	`src` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`status` text NOT NULL,
	`result` text NOT NULL,
	`plies` integer NOT NULL,
	`rating_state` text NOT NULL,
	`w_before` integer,
	`w_rd` integer,
	`w_delta` integer,
	`b_before` integer,
	`b_rd` integer,
	`b_delta` integer,
	`moves` text NOT NULL,
	`clk` text NOT NULL,
	`mirrored_at` integer NOT NULL,
	CONSTRAINT "game_status_check" CHECK(status IN ('created', 'started', 'aborted', 'mate', 'resign', 'stalemate', 'timeout', 'draw', 'repetition', 'abandon', 'noStart', 'fifty', 'insufficient', 'outoftime', 'variantEnd')),
	CONSTRAINT "game_result_check" CHECK(result IN ('1-0', '0-1', '1/2-1/2', '*')),
	CONSTRAINT "game_rated_check" CHECK(rated IN (0, 1)),
	CONSTRAINT "game_rating_state_check" CHECK(rating_state IN ('applied', 'unrated', 'failed')),
	CONSTRAINT "game_rating_applied_check" CHECK((rating_state = 'applied') = (w_before IS NOT NULL AND b_before IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `game_seq_unique` ON `game` (`seq`);--> statement-breakpoint
CREATE TABLE `game_side` (
	`user_id` integer NOT NULL,
	`game_id` text NOT NULL,
	`color` text NOT NULL,
	`opponent_id` integer NOT NULL,
	`perf` integer NOT NULL,
	`rated` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`listed` integer NOT NULL,
	`rating_after` integer,
	PRIMARY KEY(`user_id`, `game_id`),
	FOREIGN KEY (`game_id`) REFERENCES `game`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "game_side_color_check" CHECK(color IN ('w', 'b')),
	CONSTRAINT "game_side_rated_check" CHECK(rated IN (0, 1)),
	CONSTRAINT "game_side_listed_check" CHECK(listed IN (0, 1))
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `game_side_list` ON `game_side` (`user_id`,`end_ms`,`game_id`) WHERE listed = 1;--> statement-breakpoint
CREATE INDEX `game_side_hist` ON `game_side` (`user_id`,`perf`,`end_ms`) WHERE rating_after IS NOT NULL;--> statement-breakpoint
CREATE TABLE `leaderboard_entry` (
	`perf` integer NOT NULL,
	`rank` integer NOT NULL,
	`user_id` integer NOT NULL,
	`rating` integer NOT NULL,
	`rd` integer NOT NULL,
	`games` integer NOT NULL,
	`last_ms` integer NOT NULL,
	PRIMARY KEY(`perf`, `rank`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `player_rating` (
	`user_id` integer NOT NULL,
	`perf` integer NOT NULL,
	`rating` integer NOT NULL,
	`rd` integer NOT NULL,
	`provisional` integer NOT NULL,
	`games` integer NOT NULL,
	`last_ms` integer NOT NULL,
	`synced_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `perf`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `rating_dirty` (
	`user_id` integer NOT NULL,
	`perf` integer NOT NULL,
	`seq` integer NOT NULL,
	PRIMARY KEY(`user_id`, `perf`)
) WITHOUT ROWID;
