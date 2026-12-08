import type {
	Podium,
	PodiumIneligible,
	PodiumIneligibleReason,
	PodiumPlace,
	PodiumTie,
	SeasonConfig,
	SeasonState,
	SeasonWindow,
	StandingRow,
	Standings
} from './types.ts';
import { headToHead, type H2HGame } from './headtohead.ts';

export interface JoinAccount {
	/** Lichess account creation time; null when unknown. */
	createdAtLichess: number | null;
	/** Lichess rated games played; null when unknown. */
	ratedGames: number | null;
	disabled: boolean;
	tosViolation: boolean;
}

/** State of an invitation link as loaded from the DB; null when the code matched nothing. */
export interface InviteInput {
	revoked: boolean;
	expiresAt: number | null;
	maxUses: number | null;
	uses: number;
}

export interface JoinRequest {
	config: SeasonConfig;
	seasonState: SeasonState;
	account: JoinAccount;
	/** The current rules version has been accepted by the user. */
	rulesAccepted: boolean;
	invite: InviteInput | null;
	now: number;
}

export type JoinDenyReason =
	| 'season_closed'
	| 'account_not_in_good_standing'
	| 'account_age_unknown'
	| 'account_too_young'
	| 'rated_games_unknown'
	| 'too_few_rated_games'
	| 'rules_not_accepted'
	| 'invite_required'
	| 'invite_revoked'
	| 'invite_expired'
	| 'invite_exhausted';

export type JoinDecision =
	| { eligible: true; initialStatus: 'active' | 'pending' }
	| { eligible: false; reasons: readonly JoinDenyReason[] };

/** Join eligibility. Unknown data never passes; every failing reason is reported. */
export function joinEligibility(req: JoinRequest): JoinDecision {
	const { config, account, now } = req;
	const reasons: JoinDenyReason[] = [];
	if (req.seasonState !== 'scheduled' && req.seasonState !== 'live')
		reasons.push('season_closed');
	if (account.disabled || account.tosViolation) reasons.push('account_not_in_good_standing');
	if (account.createdAtLichess === null) reasons.push('account_age_unknown');
	else if (now - account.createdAtLichess < config.eligibility.minAccountAgeMs) {
		reasons.push('account_too_young');
	}
	if (account.ratedGames === null) reasons.push('rated_games_unknown');
	else if (account.ratedGames < config.eligibility.minRatedGames)
		reasons.push('too_few_rated_games');
	if (config.eligibility.requireRulesAccepted && !req.rulesAccepted)
		reasons.push('rules_not_accepted');
	if (config.registration === 'invite_only') {
		const invite = req.invite;
		if (invite === null) reasons.push('invite_required');
		else {
			if (invite.revoked) reasons.push('invite_revoked');
			if (invite.expiresAt !== null && now >= invite.expiresAt)
				reasons.push('invite_expired');
			if (invite.maxUses !== null && invite.uses >= invite.maxUses)
				reasons.push('invite_exhausted');
		}
	}
	if (reasons.length > 0) return { eligible: false, reasons };
	return { eligible: true, initialStatus: config.registration === 'open' ? 'active' : 'pending' };
}

export interface PodiumEligibilityInput {
	row: StandingRow;
	config: SeasonConfig;
	season: SeasonWindow;
	excluded: boolean;
	flagged: boolean;
}

export function podiumEligibility(
	input: PodiumEligibilityInput
): readonly PodiumIneligibleReason[] {
	const { row, config, season } = input;
	const reasons: PodiumIneligibleReason[] = [];
	if (input.excluded) reasons.push('excluded');
	if (input.flagged) reasons.push('flagged');
	if (row.countedCount < config.minCountedTournaments) reasons.push('too_few_tournaments');
	const { required, windowMs } = config.finalMonthRequirement;
	if (required) {
		const from = season.endsAt - windowMs;
		// Activity rule: any ranked entry in the final month, whether or not it made the best-N.
		if (
			!row.breakdown.some(
				(b) => b.rank !== null && b.startsAt >= from && b.startsAt < season.endsAt
			)
		) {
			reasons.push('no_final_month_tournament');
		}
	}
	return reasons;
}

/**
 * Playoff resolver for ties the mini-league leaves open. Receives users still tied and returns
 * them as ordered tiers (best first), or null when it cannot decide.
 */
export type HeadToHead = (userIds: readonly string[]) => readonly (readonly string[])[] | null;

export interface PodiumOptions {
	/** Season games used by the default head-to-head mini-league (counted tournaments only). */
	games?: readonly H2HGame[];
	/** Result of a Lichess playoff, applied to what head-to-head left tied. */
	playoff?: HeadToHead;
}

const FLAG_REASONS: ReadonlySet<string> = new Set(['tos_violation', 'disabled']);

function validTiers(
	group: readonly string[],
	tiers: readonly (readonly string[])[] | null
): readonly (readonly string[])[] | null {
	if (tiers === null) return null;
	const flat = tiers.flat();
	if (flat.length !== group.length || tiers.some((t) => t.length === 0)) return null;
	const set = new Set(flat);
	return set.size === group.length && group.every((id) => set.has(id)) ? tiers : null;
}

function placeOf(n: number): 1 | 2 | 3 | null {
	return n === 1 || n === 2 || n === 3 ? n : null;
}

interface Tier {
	ids: readonly string[];
	by: 'head_to_head' | 'playoff';
}

/**
 * Top three of the standings among podium-eligible users. Users tied on points are never ordered
 * by the general tie-break: the head-to-head mini-league decides first, then an injected playoff
 * result; whatever stays tied is returned as an unresolved tie (needs a playoff or a stated shared
 * prize) and nobody is guessed.
 */
export function podium(
	standings: Standings,
	config: SeasonConfig,
	season: SeasonWindow,
	options: PodiumOptions = {}
): Podium {
	const ineligible: PodiumIneligible[] = standings.excluded.map((e) => ({
		userId: e.userId,
		reasons: [FLAG_REASONS.has(e.reason) ? 'flagged' : 'excluded']
	}));
	const eligible: StandingRow[] = [];
	for (const row of standings.rows) {
		const reasons = podiumEligibility({ row, config, season, excluded: false, flagged: false });
		if (reasons.length === 0) eligible.push(row);
		else ineligible.push({ userId: row.userId, reasons });
	}
	const counted = new Set(
		standings.tournaments.filter((t) => t.gate === null).map((t) => t.tournamentId)
	);

	const places: PodiumPlace[] = [];
	const ties: PodiumTie[] = [];
	let pos = 1;
	let i = 0;
	while (i < eligible.length && pos <= 3) {
		const pointsNum = eligible[i]?.pointsNum;
		const group: StandingRow[] = [];
		while (i < eligible.length && eligible[i]?.pointsNum === pointsNum) {
			const row = eligible[i];
			if (row) group.push(row);
			i += 1;
		}
		const ids = group.map((r) => r.userId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		const only = group[0];
		const first = placeOf(pos);
		if (group.length === 1 && only && first) {
			places.push({ place: first, userId: only.userId, resolvedBy: 'points' });
			pos += 1;
			continue;
		}
		const league = validTiers(ids, headToHead(options.games ?? [], counted, ids)) ?? [ids];
		const tiers: Tier[] = [];
		for (const tier of league) {
			const refined =
				tier.length > 1 && options.playoff ? validTiers(tier, options.playoff(tier)) : null;
			if (refined) for (const sub of refined) tiers.push({ ids: sub, by: 'playoff' });
			else tiers.push({ ids: tier, by: 'head_to_head' });
		}
		let tierPos = pos;
		for (const tier of tiers) {
			const place = placeOf(tierPos);
			const [single] = tier.ids;
			if (place && tier.ids.length === 1 && single !== undefined) {
				places.push({ place, userId: single, resolvedBy: tier.by });
			} else if (place) {
				ties.push({
					sharedPlace: tierPos,
					slots: Math.min(tier.ids.length, 4 - tierPos),
					userIds: tier.ids,
					pointsNum: pointsNum ?? 0
				});
			}
			tierPos += tier.ids.length;
		}
		pos += group.length;
	}
	return { places, ties, needsPlayoff: ties.length > 0, ineligible };
}
