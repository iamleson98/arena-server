---
name: season-scoring
description: Rules for season scoring, lifecycle state machine, eligibility and finalist stats in server/season. Open before touching them.
---

# Season scoring

Read `docs/portal/FEATURES.md` F4 and `docs/portal/ARCHITECTURE.md` §5 first (the ladder itself is arena's, D-54).

1. **Pure functions only** in `server/season/*`: no DB, no clock, no randomness, no I/O. Inputs
   are plain objects (results, participants, config, exclusions, `now`), outputs are plain
   objects. The DB layer loads inputs and stores outputs.
2. **The ladder is not ours.** The qualifier rating is arena-core's season fold (arena D-56),
   mirrored by `server/sync`; never recompute or adjust it here. Portal code only filters it for
   final eligibility (D-43) and stores the snapshot hash at freeze.
3. **Final stage only:** round-robin pairings (Berger colours, seeds 1-4 get the extra white),
   scores, tie-breaks (points, head-to-head, Sonneborn-Berger, wins; first place then playoff
   and armageddon; other ties share places and split prizes) and the podium. Total order with
   lower user id last; test determinism by shuffling the input.
4. **Property tests** (fast-check): shuffling games never changes the result; a crosstable is
   symmetric (each game scores 1 in total); removing a disqualified player's games re-scores
   the rest consistently; the podium has at most 3 places and shared places split prizes.
5. **Lifecycle** is a table of allowed transitions with guards; the DB applies each as a
   compare-and-set (`UPDATE … WHERE status = ?`) and checks `rowsAffected = 1`; replaying an
   overdue transition at boot is a no-op when already applied.
6. **An independent recomputation test** reads the raw mirrored final games and compares with
   the materialised final standings; it must also pass after a simulated disqualification.
7. Time inputs are UTC ms passed in; never `Date.now()` inside these modules.
