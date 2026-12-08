# Runbook: Lichess sections (archived from docs/portal/RUNBOOK.md, 2026-12-08)

## 3. Lichess side (owner, once)

1. **Read the terms and send the event email first** (`docs/portal/archive/lichess-portal/LICHESS.md` open items 1 and 6): do not build on a reply you do not have.
2. **Dedicated organizer account** (D-22): a new Lichess account used for nothing else (not your personal account), with its own e-mail and 2FA. It must be a normal (non-bot) account that is allowed to create a team. Record its username (lowercase) in your password manager.
3. **Team**: create the season team with that account as leader. Join policy **by request** (so only approved players enter: `docs/portal/DECISIONS.md` D-29), a description pointing at the site and the Official Rules. Copy the team id from the URL into `LICHESS_TEAM_ID`.
4. **A second team-leader account** kept ready (D-16 rung b): add a trusted person as an additional leader of the team.
5. **OAuth client id** for player sign-in: Lichess has no app registration for public PKCE clients. Choose any unique string (for example `chess-arena-<your-domain>`) and put it in `LICHESS_CLIENT_ID`. The redirect URI is `ORIGIN` + `/auth/callback`. Players ask for **no scopes**.
6. **Organizer token**: logged in as the organizer account, create a personal API token with these scopes ticked: `tournament:write`, `team:lead` (both required), and `team:read` (reads the join requests). `msg:write` is accepted because announcements use pm-all; tick it only if you use announcements. **Tick nothing else** (not `email:read`, not `team:write`): `set-token` refuses a token without the two required scopes and warns about any other. Prefilled form: `https://lichess.org/account/oauth/token/create?scopes[]=tournament:write&scopes[]=team:lead&scopes[]=team:read&description=Chess+Arena+organizer`. Lichess tokens last about a year and cannot be refreshed: write the expiry date in the calendar (`set-token` prints it). The token goes into the database **sealed with `ORGANIZER_TOKEN_KEY`**; it never goes into the env file, git or a chat.
7. **User-Agent**: `LICHESS_USER_AGENT="chess-arena/1.0 (https://your-domain; contact-email)"`. Lichess may use that address to reach you.

**Storing the organizer token.** Set `LICHESS_ORGANIZER_ID` (the organizer's lowercase Lichess id), `LICHESS_TEAM_ID` and `ORGANIZER_TOKEN_KEY` in `/etc/chess-arena/env`, then on the server:

```bash
arena portal organizer set-token --prompt      # paste the token; nothing is echoed
arena portal organizer set-token < /path/to/token-file   # or from a file, then delete the file
arena portal organizer status --online         # id, scopes, expiry, decrypts: ok, lichess: valid
```

The token is read from stdin only: never an argument, never an environment variable, so it is not in the shell history or `ps`. `set-token` asks Lichess (`POST /api/token/test`) who owns the token and which scopes it has, and refuses: a token without `tournament:write` or `team:lead`, one that belongs to another account than `LICHESS_ORGANIZER_ID`, an expired one, a closed or flagged account, or an account that is not a leader of `LICHESS_TEAM_ID`. Extra scopes are stored with a warning. It replaces the previous row and appends an audit row without the token; the server picks the new token up on its next request, no restart. `/admin/sync` shows the token `valid`.

`arena portal organizer revoke [--also-lichess]` deletes the stored token (and with the flag also revokes it at Lichess using the token itself); without the flag, delete the entry at `https://lichess.org/account/oauth/token` as the organizer. `status` exits 1 when the token is missing, expired, undecryptable or (with `--online`) rejected by Lichess.


## 10. Manual mode: what exists today (D-16, ARCHITECTURE §10)

**Honest status: the ladder is designed, the manual mode is not built.**

What works now if the organizer token is lost, revoked or the account is limited:

- The portal keeps serving everything already mirrored (standings, profiles, history, sponsors, countdown). A request that does not require the organizer token (the lane only fails requests marked `auth: 'organizer'` when no token is available) is still sent, so public reads for finished tournaments should keep syncing while the lane is not paused. This is read from the lane code, **not tested against a real ban**: confirm it in the staging dry run by revoking the token on the test account.
- Organizer actions that need the token are disabled with an explanation: creating tournaments from the console, accepting join requests automatically, announcements by pm.
- The workaround that needs no new code: a **second team leader creates the season's tournaments by hand on Lichess** with the same settings; they are then _not_ portal-created, and by D-17 they **score 0**. So, today, the real fallback is: restore the token (new token, section 8), or switch to the second organizer account by issuing its token, or pause the season and announce a new schedule.

What does **not** exist yet (do not promise it to players or sponsors):

- an admin form "paste tournament ids" for manual mode, and the low-rate anonymous fetch for them;
- an upload of a Lichess results export through the same zod parser;
- a way to count hand-made tournaments (the `created_by_portal` rule would need an audited admin override, which would weaken D-17 and must be decided by the owner);
- rung (c) (neutral-name portal, or the archived own platform) is a months-long project.

Decision for the owner before launch (also in the launch checklist): accept this gap for season 1 (the second leader + new token path above), or have the manual-mode admin form built first.
