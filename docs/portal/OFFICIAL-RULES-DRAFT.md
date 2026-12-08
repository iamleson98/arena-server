# Official Rules (DRAFT v0.2, own platform; NOT FOR PUBLICATION before lawyer review)

> DRAFT. This text implements the defaults of `docs/portal/PLATFORM-PLAN.md` and `docs/portal/DECISIONS.md`
> D-35 to D-56. Bracketed items `[...]` are owner decisions or facts to fill in. It is not legal
> advice: a Vietnamese lawyer must review it before launch (D-52: online-game licensing, Decree
> 147/2024; promotion registration, Commercial Law and Decree 81/2018; personal income tax;
> minors; personal data, Decree 13/2023). Publish in Vietnamese and English; the Vietnamese text
> prevails. The Lichess-based v0.1 is archived in
> `docs/portal/archive/lichess-portal/OFFICIAL-RULES-DRAFT.md`.

## 1. Organizer and platform

1.1 The contest "[CONTEST NAME]" (the "Contest") is organized by [ORGANIZER NAME, ADDRESS,
CONTACT]. Sponsors are listed on the website. 1.2 All games are played on the organizer's own
platform at [chess.<domain>] (the "Platform"). The organizer runs the game server, decides
results according to these Rules and is responsible for fair-play decisions. 1.3 Times are in
Indochina Time (ICT, UTC+7).

## 2. Eligibility and registration

2.1 Entry is **free**; no purchase or payment is required to take part or to win. 2.2 A
participant must be at least **16** years old; a participant under 18 needs the consent of a
parent or legal guardian, given on the website before the Contest starts. 2.3 Registration:
create an account (Google sign-in or email and password, with a verified email), choose a
display name, join the Contest and accept these Rules. 2.4 **One person, one account.** Several
accounts, a shared account or another person playing for you lead to disqualification of every
linked account. 2.5 Display names must not impersonate others or be offensive; the organizer may
require a change. 2.6 [EXCLUDED PERSONS: organizer staff, sponsors' staff, their households].

## 3. Format and schedule

3.1 Schedule: [2] weeks of open beta (games do not count), a [10]-week **qualifier**, one review
week, the **final** on [DATES], then [7] days of review before payout. 3.2 **Sessions:** only
games started inside a published session count: Tuesday and Thursday 20:00-22:00, Saturday
20:00-22:30, Sunday 15:00-17:00 (ICT), unless the schedule on the website states otherwise
before the Contest starts. 3.3 **Time controls:** qualifier 5 minutes + 3 seconds per move;
final 10 minutes + 5 seconds per move.

## 4. Qualifier

4.1 The qualifier is a rating ladder: every participant starts at 1500 and the season rating is
computed by the Glicko-2 method over counted games, in the order they finished. 4.2 A game
**counts** when it is rated, played at 5+3, paired by the Platform's quick pairing (not a friend
challenge or a rematch), started inside a session, has at least [N] moves, and the two players
have not already played 2 counted games against each other that ICT day. 4.3 The Platform does
not pair two players from the same network in rated games. 4.4 **Ranking:** season rating, then
more counted games, then the head-to-head result. 4.5 **Final eligibility:** at least 60 counted
games against at least 20 different opponents, a rating deviation of at most 80, at least one
counted game in each of the last 3 weeks of the qualifier, these Rules accepted, no open
fair-play case, and identity verification (section 8) passed. 4.6 The 8 best-ranked eligible
participants are invited to the final; ranks 9 and 10 are reserves in that order.

## 5. Final

5.1 The final is a single round robin of 8 players at 10+5, Berger colour tables; seeds 1-4
receive the extra white game. 5.2 Players play on camera with screen sharing, recorded by the
organizer, under the proctoring instructions sent with the invitation. 5.3 **Ranking:** points
(win 1, draw ½, loss 0), then head-to-head between the tied players, then Sonneborn-Berger, then
number of wins. 5.4 A tie for **first place** after these is decided by a two-game playoff at
3+2 and, if still tied, one armageddon game [colour choice rule]. Any other tie shares the places
and the prizes of those places are split equally. 5.5 A player who cannot be reached at the start
of a round forfeits that game after [15] minutes; a player who withdraws is replaced by a reserve
only before the first round.

## 6. Incidents

6.1 Aborted games and games in which a player never moved do not count. 6.2 A player's own
disconnection, device or connection problem is that player's risk: the clock keeps running. 6.3
A failure of the Platform is handled by a **void window** published on the website with its
reason: games in that window do not count. 6.4 A final game interrupted by a failure of the
Platform is replayed from the first move with the same colours. 6.5 The organizer records every
void window and replay in an audit log.

## 7. Fair play, disqualification and appeals

7.1 Prohibited: engine or any outside assistance, account sharing, multiple accounts, collusion
(including arranged or deliberate losses), manipulation of pairings or ratings, and any attempt to
disrupt the Platform. 7.2 The organizer reviews games with statistical and engine analysis,
reports from players and network and device signals; no automatic signal alone disqualifies.
7.3 Measures: warning, temporary suspension or disqualification, each with a recorded reason. A
disqualified participant's games are removed and the ladder is recomputed without them; nobody's
rating or result is edited by hand. 7.4 Every finalist is reviewed before invitations. 7.5
**Appeals:** one appeal per participant, submitted on the website during the review period; the
organizer answers in writing before payout. The answer to the appeal is final [subject to law].

## 8. Prizes, identity verification and payment

8.1 **Prizes:** 1st [AMOUNT] VND, 2nd [AMOUNT] VND, 3rd [AMOUNT] VND in cash; places 4-8
[NON-CASH PRIZES]. Amounts are **gross of tax**: personal income tax (currently 10 % on the part
above 10,000,000 VND) is withheld as the law requires. 8.2 Results are **provisional, subject to
fair-play review**, until the review period ends. 8.3 **Identity verification (KYC)** applies to
prize winners only: an identity document and a bank account in the same name; one prize per
natural person. For a winner under 18 the prize is paid to the parent or guardian. 8.4 Prizes are
paid by bank transfer to the verified name within [30] days of the end of review; they are not
transferable. 8.5 A winner who does not complete verification within [14] days, or cannot be
verified, forfeits the prize; the organizer re-awards the place by an explicit published
decision. 8.6 For [180] days after payout a prize may be withheld or reclaimed if a violation of
these Rules is established.

## 9. Changes to these Rules

9.1 The Rules are frozen when the qualifier starts. Before that, changes are published with a
changelog and participants accept the new version. 9.2 The organizer may cancel or postpone the
Contest for reasons beyond its control, announcing it promptly.

## 10. Data and privacy

10.1 We process your account data (display name, email, sign-in identities), games, results and
technical signals (hashed network prefixes, device ids) to run the Contest and detect unfair play,
as described in the privacy notice [LINK]. 10.2 Passwords are stored only as salted hashes.
10.3 Identity documents of winners are encrypted and deleted after [RETENTION PERIOD]. 10.4 Display
names, games and results are public; user ids are not shown. 10.5 [CROSS-BORDER NOTE if hosted
outside Vietnam.] 10.6 Contact: [PRIVACY CONTACT]; you may request deletion, after which results
already published are kept in anonymised form.

## 11. Sponsors and liability

11.1 Sponsors are shown for information; link clicks are counted in aggregate; no personal data is
sold or shared with sponsors. 11.2 To the extent permitted by law, the organizer is not liable for
indirect losses. 11.3 Governing law and courts: [VIETNAM / city]. 11.4 Questions: [CONTACT].
