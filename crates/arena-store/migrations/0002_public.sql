-- Version 2: display names and the indexes of the public read surfaces. Forward-only.

-- Last known display name of a user, written by the archive transaction of a game that carried
-- names (recovered games carry none and never overwrite). updated_ms: end_ms of that game; an
-- older game never replaces a newer name.
CREATE TABLE player(
    user_id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    updated_ms INTEGER NOT NULL
);

-- Leaderboard: the best ratings of one perf, read in index order.
CREATE INDEX rating_by_perf ON rating(perf, mu_display DESC);

-- Season replay: the first game that ended at or after a season's start. Covering (feed_seq
-- is the answer), so the cursor never reads the game rows.
CREATE INDEX game_by_end ON game(end_ms, feed_seq);
