---
name: season-scoring
description: Rules for season scoring, lifecycle state machine, eligibility and finalist stats in server/season. Open before touching them.
---

# Season scoring

Read `docs/FEATURES.md` F4 and `docs/ARCHITECTURE.md` §5 first.

1. **Pure functions only** in `server/season/*`: no DB, no clock, no randomness, no I/O. Inputs
   are plain objects (results, participants, config, exclusions, `now`), outputs are plain
   objects. The DB layer loads inputs and stores outputs.
2. **Points depend only on per-tournament rank.** Exclude disqualified or flagged users
   *before* ranking each tournament so ranks close up. No rating history to repair.
3. **Total order, deterministic ties:** points, then more first places, then more podiums,
   then better average rank, then lower user id (join time is never used). Test determinism by
   shuffling the input.
4. **Property tests** (fast-check): shuffling results never changes standings; excluding a
   user never lowers anyone else's points; adding a tournament never lowers anyone's
   points; best-N never counts more than N; podium has at most 3 distinct users.
5. **Lifecycle** is a table of allowed transitions with guards; the DB applies each as a
   compare-and-set (`UPDATE … WHERE status = ?`) and checks `rowsAffected = 1`; replaying an
   overdue transition at boot is a no-op when already applied.
6. **An independent recomputation test** reads raw `tournament_result` rows and compares with
   the materialised `season_standing`; it must also pass after a simulated disqualification.
7. Time inputs are UTC ms passed in; never `Date.now()` inside these modules.
