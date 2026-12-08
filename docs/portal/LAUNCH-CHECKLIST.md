# Launch checklist (own platform)

The definition of deploy-ready from `docs/portal/PLATFORM-PLAN.md`, plus the owner's legal and
operational items (§E). The Lichess checklist is archived in
`docs/portal/archive/lichess-portal/LAUNCH-CHECKLIST.md`. Everything that changes production is run by
the owner, by hand (`docs/portal/RUNBOOK.md`).

## A. Deploy-ready (go / no-go gates)

- [ ] All gates green in both repos (portal: `verifying-changes` full gate and e2e; arena: its
  own gates).
- [ ] Load ladder at **twice the expected peak** with the abuse limits on, from Vietnam against
  the real box; numbers recorded in `docs/portal/CAPACITY.md`.
- [ ] Restore drill for **both** databases (portal SQLite and arena store) from the off-box copy.
- [ ] A graceful deploy during live games loses nothing (arena drain and resume).
- [ ] A ban survives a restart of arena (reconciler re-pushes within 30 s; tickets refused).
- [ ] Season standings equal an **independent replay** from a backup.
- [ ] A **dry-run season** finalised, including a disqualification and an appeal.
- [ ] Rules and privacy notice published in vi and en.
- [ ] Legal flags (section B) answered.
- [ ] Alerting fires in a test (chat webhook and external uptime ping).
- [ ] Rollback rehearsed.

## B. Owner items (legal; not legal advice)

1. [ ] **Lawyer review (D-52), blocks launch:** online-game licensing (Decree 147/2024);
   promotion registration (Commercial Law, Decree 81/2018); the rules text adapted from
   `docs/portal/OFFICIAL-RULES-DRAFT.md`.
2. [ ] Free entry confirmed in every channel (no paid perk changes eligibility).
3. [ ] Prize tax: 10 % personal income tax withheld on prizes above 10 million VND; prizes stated
   gross of tax.
4. [ ] Minors: guardian consent flow and payout to the guardian.
5. [ ] Personal data (Decree 13/2023 and the 2025 law): privacy notice, cross-border dossier if
   hosted abroad, KYC documents encrypted and deleted after the retention period.
6. [ ] Payout by bank transfer to the KYC name; "provisional, subject to fair-play review" shown
   until final.

## C. Owner items (operational)

1. [ ] Confirm the default decisions D-38 to D-51.
2. [ ] Domain, Cloudflare zone, tunnel and Access on `/admin`; `play.<domain>` certificate for
   arena.
3. [ ] VPS in Vietnam or Singapore (D-39); secrets on the box only: arena API key file, ticket
   signing key, admin key, OAuth client secret, email service key; none in a backup.
4. [ ] Google OAuth client and the email service (sender domain, SPF/DKIM).
5. [ ] Sponsors and prize amounts entered and audited.
6. [ ] Proctoring setup for the final (camera, screen share, recording, a reserve contact).
