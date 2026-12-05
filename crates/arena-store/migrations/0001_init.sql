-- Version 1: the whole schema. Forward-only; later versions are new files.

CREATE TABLE meta(
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
) WITHOUT ROWID;

-- active_journal: 0 or 1, the journal table records are appended to.
-- rotating: 1 between begin_rotation and finish_rotation (the other table still holds data).
-- id_high_water: largest game id ever journaled or archived (for GameIdGen::resume).
-- feed_seq: last `game.feed_seq` handed out; bumped inside the writer transaction that archives
-- a game (single writer, so commit order equals seq order).
INSERT INTO meta(key, value) VALUES
    ('schema_version', 0),
    ('active_journal', 0),
    ('rotating', 0),
    ('id_high_water', 0),
    ('feed_seq', 0);

-- Append-only journal, two rotating tables, no secondary index. kind: 1 Create, 2 Move,
-- 3 Snapshot, 4 End (the codec tags); ply: the move's ply, the snapshot's move count, else 0.
CREATE TABLE journal_0(
    seq INTEGER PRIMARY KEY,
    game_id INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    ply INTEGER NOT NULL,
    payload BLOB NOT NULL
);
CREATE TABLE journal_1(
    seq INTEGER PRIMARY KEY,
    game_id INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    ply INTEGER NOT NULL,
    payload BLOB NOT NULL
);

-- One row per finished game. rating_state: 0 unrated, 1 applied, 2 failed (RatingError or
-- self play); the six rating columns are NULL unless the state is 1. archive: codec archive blob.
-- feed_seq: commit order of the archive transactions, the cursor of the portal feed (game ids are
-- ordered by creation, not by end, so they cannot be).
CREATE TABLE game(
    id INTEGER PRIMARY KEY,
    white INTEGER NOT NULL,
    black INTEGER NOT NULL,
    initial_cs INTEGER NOT NULL,
    increment_cs INTEGER NOT NULL,
    rated INTEGER NOT NULL,
    perf INTEGER NOT NULL,
    flags INTEGER NOT NULL,
    source_id INTEGER NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    status INTEGER NOT NULL,
    outcome INTEGER NOT NULL,
    plies INTEGER NOT NULL,
    rating_state INTEGER NOT NULL,
    white_before INTEGER,
    white_rd INTEGER,
    white_delta INTEGER,
    black_before INTEGER,
    black_rd INTEGER,
    black_delta INTEGER,
    archive BLOB NOT NULL,
    feed_seq INTEGER NOT NULL UNIQUE
);

CREATE TABLE user_game(
    user_id INTEGER NOT NULL,
    ended_ms INTEGER NOT NULL,
    game_id INTEGER NOT NULL,
    PRIMARY KEY(user_id, ended_ms, game_id)
) WITHOUT ROWID;

CREATE TABLE rating(
    user_id INTEGER NOT NULL,
    perf INTEGER NOT NULL,
    mu_display REAL NOT NULL,
    rd REAL NOT NULL,
    sigma REAL NOT NULL,
    nb INTEGER NOT NULL,
    last_ms INTEGER NOT NULL,
    PRIMARY KEY(user_id, perf)
) WITHOUT ROWID;
