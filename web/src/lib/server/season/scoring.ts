import { validateBands } from './bands.ts';
import { finishedPastCap, pointsDenominator, weekIndex, weightPerMille } from './rules.ts';
import type {
	BreakdownEntry,
	ExcludedUser,
	Exclusion,
	NotCountedReason,
	ParticipantInput,
	Result,
	ResultInput,
	ScoringError,
	SeasonConfig,
	SeasonWindow,
	StandingRow,
	Standings,
	TournamentGate,
	TournamentInput,
	TournamentSummary
} from './types.ts';

export interface ScoringInput {
	config: SeasonConfig;
	season: SeasonWindow;
	tournaments: readonly TournamentInput[];
	results: readonly ResultInput[];
	participants: readonly ParticipantInput[];
	exclusions: readonly Exclusion[];
}

export interface TournamentScoringEntry {
	userId: string;
	/** Rank after closing up removed users; null when not ranked. `bracket_pending` keeps its slot. */
	rank: number | null;
	/** Exact numerator over `pointsDenominator(config)`. */
	pointsNum: number;
	reason?: NotCountedReason;
}

export interface TournamentScoring {
	tournamentId: string;
	gate: TournamentGate | null;
	field: number;
	scale: number;
	weight: number;
	bracketPending: number;
	/** Sorted by Lichess rank, then user id. */
	entries: readonly TournamentScoringEntry[];
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const finite = (n: number): boolean => Number.isFinite(n);
const isInt = (n: number, min: number): boolean => Number.isInteger(n) && n >= min;
const isNonNegInt = (n: number): boolean => isInt(n, 0);

export function validateConfig(config: SeasonConfig): ScoringError[] {
	const bad: string[] = [];
	const table = config.pointsTable;
	if (!table.every(isNonNegInt)) bad.push('pointsTable');
	else if (table.some((v, i) => i > 0 && v > (table[i - 1] ?? 0)))
		bad.push('pointsTable (must not increase)');
	if (!isNonNegInt(config.participationPoints)) bad.push('participationPoints');
	if (!isInt(config.bestN, 1)) bad.push('bestN');
	if (!isInt(config.fieldScaleK, 1)) bad.push('fieldScaleK');
	if (!isInt(config.minField, 1)) bad.push('minField');
	const swiss = weightPerMille(config.swissMultiplier);
	const arena = weightPerMille(config.arenaWeight);
	if (swiss === null || arena === null) bad.push('weights (per-mille grid)');
	else {
		if (arena <= 0) bad.push('arenaWeight');
		if (swiss < arena) bad.push('swissMultiplier (>= arenaWeight)');
		if (swiss < 1000) bad.push('swissMultiplier (>= 1)');
	}
	if (!isInt(config.weeklyCap, 1)) bad.push('weeklyCap');
	if (!finite(config.weekOffsetMs)) bad.push('weekOffsetMs');
	if (!isNonNegInt(config.minCountedTournaments)) bad.push('minCountedTournaments');
	const month = config.finalMonthRequirement.windowMs;
	if (!(finite(month) && month >= 0)) bad.push('finalMonthRequirement.windowMs');
	if (!(finite(config.closingCapMs) && config.closingCapMs >= 0)) bad.push('closingCapMs');
	if (!(finite(config.reviewHoldDays) && config.reviewHoldDays >= 0)) bad.push('reviewHoldDays');
	const e = config.eligibility;
	if (!(finite(e.minAccountAgeMs) && e.minAccountAgeMs >= 0))
		bad.push('eligibility.minAccountAgeMs');
	if (!isNonNegInt(e.minRatedGames)) bad.push('eligibility.minRatedGames');
	if (config.bands !== undefined) {
		for (const problem of validateBands(config.bands)) bad.push(`bands (${problem})`);
	}
	return bad.map((field) => ({ code: 'invalid_config', message: `invalid ${field}` }));
}

/** Input validation: structural problems, duplicates and any non-finite number. */
export function validateInput(
	input: ScoringInput,
	provisional: ReadonlySet<string>
): ScoringError[] {
	const errors = validateConfig(input.config);
	const { season } = input;
	if (!finite(season.startsAt) || !finite(season.endsAt) || season.endsAt <= season.startsAt) {
		errors.push({ code: 'invalid_season', message: 'season must end after it starts' });
	}
	const tournaments = new Map<string, TournamentInput>();
	for (const t of input.tournaments) {
		if (tournaments.has(t.id)) {
			errors.push({ code: 'duplicate_tournament', message: `duplicate tournament ${t.id}` });
		}
		tournaments.set(t.id, t);
		const badFinish =
			t.finishedAt === null
				? t.status === 'finished' && !provisional.has(t.id)
				: !finite(t.finishedAt);
		if (
			!finite(t.startsAt) ||
			badFinish ||
			(t.bracketCap !== undefined && !finite(t.bracketCap)) ||
			(t.fieldOverride !== undefined && !isNonNegInt(t.fieldOverride))
		) {
			errors.push({
				code: 'invalid_tournament',
				message: `bad numbers for tournament ${t.id}`
			});
		}
	}
	const seen = new Set<string>();
	const ranks = new Map<string, Set<number>>();
	for (const r of input.results) {
		const key = `${r.tournamentId}\u0000${r.userId}`;
		if (seen.has(key)) {
			errors.push({
				code: 'duplicate_result',
				message: `duplicate result ${r.tournamentId}/${r.userId}`
			});
		}
		seen.add(key);
		const t = tournaments.get(r.tournamentId);
		if (!t) {
			errors.push({
				code: 'unknown_tournament',
				message: `result for unknown tournament ${r.tournamentId}`
			});
			continue;
		}
		if (!isInt(r.lichessRank, 1) || (r.rating !== null && !finite(r.rating))) {
			errors.push({
				code: 'invalid_result',
				message: `bad numbers for ${r.tournamentId}/${r.userId}`
			});
			continue;
		}
		if (t.finalized && !provisional.has(t.id)) {
			const used = ranks.get(t.id) ?? new Set<number>();
			if (used.has(r.lichessRank)) {
				errors.push({
					code: 'duplicate_rank',
					message: `duplicate rank ${r.lichessRank} in ${t.id}`
				});
			}
			used.add(r.lichessRank);
			ranks.set(t.id, used);
		}
	}
	const users = new Set<string>();
	for (const p of input.participants) {
		if (users.has(p.userId)) {
			errors.push({
				code: 'duplicate_participant',
				message: `duplicate participant ${p.userId}`
			});
		}
		users.add(p.userId);
		if (
			!finite(p.joinedAt) ||
			p.ratingHistory.some((h) => !finite(h.at) || !finite(h.rating))
		) {
			errors.push({
				code: 'invalid_participant',
				message: `bad numbers for participant ${p.userId}`
			});
		}
	}
	return errors;
}

interface Context {
	config: SeasonConfig;
	season: SeasonWindow;
	participants: ReadonlyMap<string, ParticipantInput>;
	excluded: ReadonlyMap<string, string>;
	weightMilli: { arena: number; swiss: number };
}

function buildExcluded(
	participants: readonly ParticipantInput[],
	exclusions: readonly Exclusion[]
): Map<string, string> {
	const reasons = new Map<string, string[]>();
	const add = (userId: string, reason: string) => {
		const list = reasons.get(userId);
		if (list) list.push(reason);
		else reasons.set(userId, [reason]);
	};
	for (const e of exclusions) add(e.userId, e.reason);
	for (const p of participants) {
		if (p.tosViolation) add(p.userId, 'tos_violation');
		if (p.disabled) add(p.userId, 'disabled');
		if (p.status === 'dq') add(p.userId, 'disqualified');
	}
	const out = new Map<string, string>();
	for (const [userId, list] of reasons)
		out.set(userId, [...list].sort(compareText)[0] ?? 'excluded');
	return out;
}

function makeContext(input: ScoringInput): Context {
	return {
		config: input.config,
		season: input.season,
		participants: new Map(input.participants.map((p) => [p.userId, p])),
		excluded: buildExcluded(input.participants, input.exclusions),
		weightMilli: {
			arena: weightPerMille(input.config.arenaWeight) ?? 0,
			swiss: weightPerMille(input.config.swissMultiplier) ?? 0
		}
	};
}

function gateOf(
	ctx: Context,
	t: TournamentInput,
	field: number,
	provisional: boolean
): TournamentGate | null {
	if (!t.createdByPortal) return 'not_portal';
	if (!provisional && t.status !== 'finished') return 'not_finished';
	if (finishedPastCap(t.finishedAt, ctx.season, ctx.config.closingCapMs))
		return 'past_closing_cap';
	if (!provisional && !t.finalized) return 'not_finalized';
	if (t.startsAt < ctx.season.startsAt) return 'before_season_start';
	if (t.startsAt >= ctx.season.endsAt) return 'after_season_end';
	const scope = ctx.config.perfScope;
	if (scope.length > 0 && !scope.includes(t.perf)) return 'out_of_scope';
	if (field < ctx.config.minField) return 'below_min_field';
	return null;
}

/** Peak of the tournament's perf over [season start, tournament start]; none means pending. */
function bracketState(
	ctx: Context,
	t: TournamentInput,
	p: ParticipantInput
): 'ok' | 'void' | 'pending' {
	if (t.bracketCap === undefined) return 'ok';
	let peak = -Infinity;
	for (const h of p.ratingHistory) {
		if (
			h.perf === t.perf &&
			h.at >= ctx.season.startsAt &&
			h.at <= t.startsAt &&
			h.rating > peak
		) {
			peak = h.rating;
		}
	}
	if (peak === -Infinity) return 'pending';
	return peak > t.bracketCap ? 'void' : 'ok';
}

function userReason(
	ctx: Context,
	r: ResultInput
): Exclude<
	NotCountedReason,
	TournamentGate | 'bracket_pending' | 'weekly_cap' | 'beyond_best_n'
> | null {
	const p = ctx.participants.get(r.userId);
	if (!p || (p.status !== 'active' && p.status !== 'dq')) return 'not_active';
	if (ctx.excluded.has(r.userId)) return 'excluded';
	if (!r.played) return 'not_played';
	return null;
}

function scoreTournament(
	ctx: Context,
	t: TournamentInput,
	results: readonly ResultInput[],
	provisional: boolean
): TournamentScoring {
	const mine = [...results].sort(
		(a, b) => a.lichessRank - b.lichessRank || compareText(a.userId, b.userId)
	);
	// The field is fixed by everyone ever accepted who played (removed and disqualified players
	// included), so later removals never shrink anyone's scale.
	let counted = 0;
	for (const r of mine) {
		const status = ctx.participants.get(r.userId)?.status;
		if (r.played && (status === 'active' || status === 'dq' || status === 'removed'))
			counted += 1;
	}
	const field = t.fieldOverride ?? counted;
	const K = ctx.config.fieldScaleK;
	const weightMilli = t.kind === 'swiss' ? ctx.weightMilli.swiss : ctx.weightMilli.arena;
	const gate = gateOf(ctx, t, field, provisional);

	let nextRank = 1;
	let bracketPending = 0;
	const entries = mine.map((r): TournamentScoringEntry => {
		const reason = gate ?? userReason(ctx, r);
		const p = ctx.participants.get(r.userId);
		const bracket = reason === null && p ? bracketState(ctx, t, p) : 'ok';
		if (reason !== null) return { userId: r.userId, rank: null, pointsNum: 0, reason };
		if (bracket === 'void')
			return { userId: r.userId, rank: null, pointsNum: 0, reason: 'bracket_void' };
		const rank = nextRank++;
		if (bracket === 'pending') {
			bracketPending += 1;
			return { userId: r.userId, rank, pointsNum: 0, reason: 'bracket_pending' };
		}
		const base = ctx.config.pointsTable[rank - 1] ?? ctx.config.participationPoints;
		return { userId: r.userId, rank, pointsNum: base * Math.min(field, K) * weightMilli };
	});
	return {
		tournamentId: t.id,
		gate,
		field,
		scale: Math.min(1, field / K),
		weight: weightMilli / 1000,
		bracketPending,
		entries
	};
}

/** Points of every result of one tournament. Never throws; bad input comes back as errors. */
export function tournamentPoints(
	input: Omit<ScoringInput, 'tournaments'> & { tournament: TournamentInput }
): Result<TournamentScoring> {
	const full: ScoringInput = { ...input, tournaments: [input.tournament] };
	const errors = validateInput(full, new Set());
	if (errors.length > 0) return { ok: false, errors };
	return {
		ok: true,
		value: scoreTournament(makeContext(full), input.tournament, input.results, false)
	};
}

interface Candidate {
	tournament: TournamentInput;
	entry: TournamentScoringEntry;
}

/** Higher value first; equal values by lower tournament id (never by start time). */
const byValue = (a: Candidate, b: Candidate): number =>
	b.entry.pointsNum - a.entry.pointsNum || compareText(a.tournament.id, b.tournament.id);

/** Applies the weekly cap, then best-N; returns the ids not counted with their reason. */
function selectCounted(
	config: SeasonConfig,
	candidates: readonly Candidate[]
): Map<string, 'weekly_cap' | 'beyond_best_n'> {
	const dropped = new Map<string, 'weekly_cap' | 'beyond_best_n'>();
	const weeks = new Map<number, Candidate[]>();
	for (const c of candidates) {
		const week = weekIndex(c.tournament.startsAt, config.weekOffsetMs);
		const list = weeks.get(week);
		if (list) list.push(c);
		else weeks.set(week, [c]);
	}
	const kept: Candidate[] = [];
	for (const list of weeks.values()) {
		list.sort(byValue);
		kept.push(...list.slice(0, config.weeklyCap));
		for (const c of list.slice(config.weeklyCap)) dropped.set(c.tournament.id, 'weekly_cap');
	}
	kept.sort(byValue);
	for (const c of kept.slice(config.bestN)) dropped.set(c.tournament.id, 'beyond_best_n');
	return dropped;
}

interface Keyed {
	num: number;
	rankSum: number;
	row: Omit<StandingRow, 'rank'>;
}

function compareRows(a: Keyed, b: Keyed): number {
	if (a.num !== b.num) return b.num - a.num;
	if (a.row.firstPlaces !== b.row.firstPlaces) return b.row.firstPlaces - a.row.firstPlaces;
	if (a.row.podiums !== b.row.podiums) return b.row.podiums - a.row.podiums;
	// Better (lower) average rank first; compare rankSum/count exactly with integers.
	const na = a.row.countedCount;
	const nb = b.row.countedCount;
	if (na > 0 && nb > 0) {
		const diff = a.rankSum * nb - b.rankSum * na;
		if (diff !== 0) return diff;
	} else if (na !== nb) {
		return na > 0 ? -1 : 1;
	}
	return compareText(a.row.userId, b.row.userId);
}

/**
 * Standings core. `provisional` ids are scored as if finished and final (live projection only);
 * the official path passes an empty set.
 */
export function computeStandings(
	input: ScoringInput,
	provisional: ReadonlySet<string>
): Result<Standings> {
	const errors = validateInput(input, provisional);
	if (errors.length > 0) return { ok: false, errors };
	const ctx = makeContext(input);
	const tournaments = [...input.tournaments].sort((a, b) => compareText(a.id, b.id));

	const byTournament = new Map<string, ResultInput[]>();
	for (const r of input.results) {
		const list = byTournament.get(r.tournamentId);
		if (list) list.push(r);
		else byTournament.set(r.tournamentId, [r]);
	}

	const scorings = new Map<string, TournamentScoring>();
	const candidatesOf = new Map<string, Candidate[]>();
	const entriesOf = new Map<string, Candidate[]>();
	for (const t of tournaments) {
		const scoring = scoreTournament(
			ctx,
			t,
			byTournament.get(t.id) ?? [],
			provisional.has(t.id)
		);
		scorings.set(t.id, scoring);
		for (const entry of scoring.entries) {
			const all = entriesOf.get(entry.userId);
			if (all) all.push({ tournament: t, entry });
			else entriesOf.set(entry.userId, [{ tournament: t, entry }]);
			if (entry.reason !== undefined) continue;
			const list = candidatesOf.get(entry.userId);
			if (list) list.push({ tournament: t, entry });
			else candidatesOf.set(entry.userId, [{ tournament: t, entry }]);
		}
	}

	const rows: Keyed[] = [];
	for (const p of input.participants) {
		if (p.status !== 'active' || ctx.excluded.has(p.userId)) continue;
		const dropped = selectCounted(input.config, candidatesOf.get(p.userId) ?? []);
		const breakdown: BreakdownEntry[] = [];
		let num = 0;
		let firstPlaces = 0;
		let podiums = 0;
		let countedCount = 0;
		let rankSum = 0;
		for (const { tournament: t, entry } of entriesOf.get(p.userId) ?? []) {
			const scoring = scorings.get(t.id);
			const reason = entry.reason ?? dropped.get(t.id);
			const counted = reason === undefined;
			breakdown.push({
				tournamentId: t.id,
				kind: t.kind,
				startsAt: t.startsAt,
				counted,
				pointsNum: entry.pointsNum,
				rank: entry.rank,
				field: scoring?.field ?? 0,
				scale: scoring?.scale ?? 0,
				weight: scoring?.weight ?? 0,
				...(reason === undefined ? {} : { reason })
			});
			if (counted && entry.rank !== null) {
				num += entry.pointsNum;
				countedCount += 1;
				rankSum += entry.rank;
				if (entry.rank === 1) firstPlaces += 1;
				if (entry.rank <= 3) podiums += 1;
			}
		}
		breakdown.sort(
			(a, b) => a.startsAt - b.startsAt || compareText(a.tournamentId, b.tournamentId)
		);
		rows.push({
			num,
			rankSum,
			row: {
				userId: p.userId,
				pointsNum: num,
				countedCount,
				firstPlaces,
				podiums,
				averageRank: countedCount > 0 ? rankSum / countedCount : null,
				breakdown
			}
		});
	}
	rows.sort(compareRows);

	const excludedUsers: ExcludedUser[] = [...ctx.excluded]
		.map(([userId, reason]) => ({ userId, reason }))
		.sort((a, b) => compareText(a.userId, b.userId));
	const summaries: TournamentSummary[] = tournaments.map((t) => {
		const s = scorings.get(t.id);
		return {
			tournamentId: t.id,
			gate: s?.gate ?? null,
			field: s?.field ?? 0,
			scale: s?.scale ?? 0,
			weight: s?.weight ?? 0,
			bracketPending: s?.bracketPending ?? 0
		};
	});
	return {
		ok: true,
		value: {
			pointsDen: pointsDenominator(input.config),
			rows: rows.map(({ row }, i) => ({ ...row, rank: i + 1 })),
			excluded: excludedUsers,
			tournaments: summaries
		}
	};
}

/**
 * Official season standings from the mirror: best-N per user with a per-week cap, exact integer
 * points and a deterministic total order (points, first places, podiums, average rank, lower user
 * id). Never throws.
 */
export function seasonStandings(input: ScoringInput): Result<Standings> {
	return computeStandings(input, new Set());
}
