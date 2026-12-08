-- Version 3: the persisted deny list (D-63). Forward-only.

-- A user refused at login until until_ms (Unix ms; 9223372036854775807 is for good), written by
-- the admin API (POST /api/v1/revoke) and deleted when the ban is lifted. Loaded at start;
-- rows that ended are deleted then. created_ms: when the ban was last set.
CREATE TABLE ban(
    user_id INTEGER PRIMARY KEY,
    until_ms INTEGER NOT NULL,
    created_ms INTEGER NOT NULL
);
