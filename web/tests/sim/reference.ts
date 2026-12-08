import type { Db } from '../../src/lib/server/db/connection.ts';

// An independent statement of the scoring rules (docs/FEATURES.md F4): plain SQL over the raw
// rows and integer arithmetic, sharing no code with the season module. The simulation compares
// every official standing row against it.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The rules of the simulated season: the defaults except `minCountedTournaments`. */
export const RULES = {
	table: [25, 18, 15, 12, 10, 8, 6, 4, 2, 1],
	fieldScaleK: 30,
	minField: 8,
	/** Weights in thousandths: arena x1, swiss x1.5. */
	milli: { arena: 1000, swiss: 1500 },
	closingCapMs: 3 * HOUR,
	minCounted: 3,
	finalMonthMs: 30 * DAY,
	weeklyCap: 3,
	bestN: 8,
	perf: 'blitz'
} as const;

export const POINTS_DEN = RULES.fieldScaleK * 1000;

export interface RefEntry {
	tournamentId: string;
	rank: number;
	num: number;
}

export interface RefRow {
	userId: string;
	rank: number;
	/** Exact numerator over `POINTS_DEN`. */
	num: number;
	counted: number;
	firstPlaces: number;
	podiums: number;
	finalMonthEntry: boolean;
	entries: RefEntry[];
}

export interface RefTournament {
	id: string;
	field: number;
	/** Why nothing scores, or null when it does. */
	gate: string | null;
}

export interface Reference {
	rows: RefRow[];
	tournaments: RefTournament[];
}

interface Participant {
	status: string;
	tos: number;
	disabled: number;
}

const weekOf = (ms: number): number => Math.floor((ms + 7 * HOUR - 4 * DAY) / (7 * DAY));

/** Standings from the raw rows, as the rules say. Throws on anything the rules cannot score yet. */
export function expectedStandings(db: Db, seasonId: string): Reference {
	const sql = db.$client;
	const season = sql
		.prepare('SELECT starts_at AS startsAt, ends_at AS endsAt FROM season WHERE id = ?')
		.get(seasonId) as { startsAt: number; endsAt: number };
	const participants = new Map<string, Participant>(
		(
			sql
				.prepare(
					`SELECT p.user_id AS id, p.status AS status, u.tos_violation AS tos, u.disabled AS disabled
					 FROM season_participant p JOIN user u ON u.lichess_id = p.user_id WHERE p.season_id = ?`
				)
				.all(seasonId) as ({ id: string } & Participant)[]
		).map((p) => [p.id, p])
	);
	const tournaments = sql
		.prepare(
			`SELECT id, kind, perf, starts_at AS startsAt, finished_at AS finishedAt, status,
			        bracket_cap AS cap
			 FROM tournament WHERE season_id = ? AND created_by_portal = 1 AND starts_at < ?`
		)
		.all(seasonId, season.endsAt) as {
		id: string;
		kind: 'arena' | 'swiss';
		perf: string | null;
		startsAt: number;
		finishedAt: number | null;
		status: string;
		cap: number | null;
	}[];

	const summaries: RefTournament[] = [];
	const entries = new Map<string, (RefEntry & { startsAt: number })[]>();
	for (const t of tournaments) {
		const results = sql
			.prepare(
				`SELECT user_id AS userId, lichess_rank AS rank, games_played AS games, absent
				 FROM tournament_result WHERE tournament_id = ? AND final = 1
				 ORDER BY lichess_rank, user_id`
			)
			.all(t.id) as {
			userId: string;
			rank: number;
			games: number | null;
			absent: number;
		}[];
		const played = (r: (typeof results)[number]) =>
			!r.absent && (r.games === null || r.games > 0);
		// The field: players who played and were ever accepted (never a pending or unknown account).
		const field = results.filter(
			(r) =>
				played(r) &&
				['active', 'dq', 'removed'].includes(participants.get(r.userId)?.status ?? '')
		).length;
		const gate =
			t.status !== 'finished'
				? 'not_finished'
				: t.finishedAt === null || t.finishedAt > season.endsAt + RULES.closingCapMs
					? 'past_closing_cap'
					: results.length === 0
						? 'not_finalized'
						: t.startsAt < season.startsAt
							? 'before_season_start'
							: t.perf !== RULES.perf
								? 'out_of_scope'
								: field < RULES.minField
									? 'below_min_field'
									: null;
		summaries.push({ id: t.id, field, gate });
		if (gate !== null) continue;
		let rank = 0;
		for (const r of results) {
			const p = participants.get(r.userId);
			if (!p || !['active', 'dq'].includes(p.status)) continue;
			if (p.status === 'dq' || p.tos || p.disabled) continue;
			if (!played(r)) continue;
			if (t.cap !== null) {
				const peak = sql
					.prepare(
						'SELECT peak_rating AS peak FROM rating_history_snapshot WHERE season_id = ? AND user_id = ? AND perf = ?'
					)
					.get(seasonId, r.userId, t.perf) as { peak: number } | undefined;
				if (!peak) throw new Error(`rating snapshot of ${r.userId} is missing`);
				if (peak.peak > t.cap) continue; // peaked above the bracket: void, ranks close up
			}
			rank += 1;
			const base = RULES.table[rank - 1] ?? 1;
			const num = base * Math.min(field, RULES.fieldScaleK) * RULES.milli[t.kind];
			const list = entries.get(r.userId) ?? [];
			list.push({ tournamentId: t.id, rank, num, startsAt: t.startsAt });
			entries.set(r.userId, list);
		}
	}

	const rows: Omit<RefRow, 'rank'>[] = [];
	for (const [userId, p] of participants) {
		if (p.status !== 'active' || p.tos || p.disabled) continue;
		const own = entries.get(userId) ?? [];
		// The simulated season keeps every week under the cap and the count under best-N: the
		// precondition that lets this reference skip both rules.
		const perWeek = new Map<number, number>();
		for (const e of own)
			perWeek.set(weekOf(e.startsAt), (perWeek.get(weekOf(e.startsAt)) ?? 0) + 1);
		if ([...perWeek.values()].some((n) => n > RULES.weeklyCap) || own.length > RULES.bestN) {
			throw new Error(`${userId} needs the weekly cap or best-N: extend the reference`);
		}
		rows.push({
			userId,
			num: own.reduce((sum, e) => sum + e.num, 0),
			counted: own.length,
			firstPlaces: own.filter((e) => e.rank === 1).length,
			podiums: own.filter((e) => e.rank <= 3).length,
			finalMonthEntry: own.some((e) => e.startsAt >= season.endsAt - RULES.finalMonthMs),
			entries: own.map(({ tournamentId, rank, num }) => ({ tournamentId, rank, num }))
		});
	}
	const rankSum = (r: Omit<RefRow, 'rank'>) => r.entries.reduce((s, e) => s + e.rank, 0);
	rows.sort((a, b) => {
		if (a.num !== b.num) return b.num - a.num;
		if (a.firstPlaces !== b.firstPlaces) return b.firstPlaces - a.firstPlaces;
		if (a.podiums !== b.podiums) return b.podiums - a.podiums;
		if (a.counted > 0 && b.counted > 0) {
			const diff = rankSum(a) * b.counted - rankSum(b) * a.counted;
			if (diff !== 0) return diff;
		} else if (a.counted !== b.counted) return a.counted > 0 ? -1 : 1;
		return a.userId < b.userId ? -1 : 1;
	});
	return { rows: rows.map((r, i) => ({ ...r, rank: i + 1 })), tournaments: summaries };
}

export interface RefPodium {
	places: { place: number; userId: string }[];
	/** Users tied on points for a podium place (head-to-head aside), best group first. */
	ties: { sharedPlace: number; userIds: string[]; num: number }[];
}

/** The top three among players with enough counted tournaments and a final-month entry. */
export function expectedPodium(reference: Reference): RefPodium {
	const eligible = reference.rows.filter(
		(r) => r.counted >= RULES.minCounted && r.finalMonthEntry
	);
	const places: RefPodium['places'] = [];
	const ties: RefPodium['ties'] = [];
	let position = 1;
	let i = 0;
	while (i < eligible.length && position <= 3) {
		const num = eligible[i]!.num;
		const group = eligible.filter((r) => r.num === num);
		i += group.length;
		const ids = group.map((r) => r.userId).sort();
		if (group.length === 1) places.push({ place: position, userId: ids[0]! });
		else ties.push({ sharedPlace: position, userIds: ids, num });
		position += group.length;
	}
	return { places, ties };
}
