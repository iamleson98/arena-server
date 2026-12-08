// Owner-only finalist report: pure statistics over plain arrays supplied by the DB layer.

export interface FinalistGame {
	id: string;
	tournamentId: string;
	whiteId: number;
	blackId: number;
	result: 'white' | 'black' | 'draw';
	/** Full moves played. */
	moves: number;
	/** Wall-clock length of the game in ms; null when unknown. */
	durationMs: number | null;
	/** Time spent per move in ms (from Lichess clocks); null when not available. */
	moveTimesMs: { white: readonly number[]; black: readonly number[] } | null;
	/** Lichess accuracy (0-100) per side where analysed. */
	accuracy: { white?: number; black?: number } | null;
}

export interface SessionNetHash {
	userId: number;
	hash: string;
}

export interface FinalistInput {
	finalists: readonly number[];
	games: readonly FinalistGame[];
	sessionNets: readonly SessionNetHash[];
	/** Thresholds; defaults 3 games, 10 moves, 30 000 ms. */
	pairMinGames?: number;
	shortMoves?: number;
	shortMs?: number;
}

export interface OpponentCount {
	opponentId: number;
	games: number;
}

export interface ShortWinGroup {
	loserId: number;
	gameIds: readonly string[];
}

export interface AccuracySummary {
	games: number;
	mean: number | null;
	min: number | null;
	max: number | null;
}

export interface FinalistStats {
	userId: number;
	games: number;
	tournaments: number;
	/** Opponents met in at least `pairMinGames` games, most frequent first. */
	repeatedOpponents: readonly OpponentCount[];
	mostFrequentOpponent: OpponentCount | null;
	/** Share of all the finalist's games played against the most frequent opponent (0 to 1). */
	mostFrequentShare: number;
	/** Short games (< shortMoves moves or < shortMs) won by this finalist, grouped by loser. */
	shortWins: readonly ShortWinGroup[];
	moveTimeCount: number;
	moveTimeMeanMs: number | null;
	/** Population variance in ms squared. */
	moveTimeVarianceMs2: number | null;
	accuracy: AccuracySummary;
}

export interface CommonOpponents {
	a: number;
	b: number;
	opponentIds: readonly number[];
}

export interface SessionOverlap {
	a: number;
	b: number;
	sharedHashes: readonly string[];
}

export interface FinalistReport {
	finalists: readonly FinalistStats[];
	commonOpponents: readonly CommonOpponents[];
	sessionOverlaps: readonly SessionOverlap[];
	/** Games that were unusable (same player on both sides, negative or non-finite numbers). */
	skippedGameIds: readonly string[];
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byId = (a: number, b: number): number => a - b;

function validGame(g: FinalistGame): boolean {
	const times = g.moveTimesMs ? [...g.moveTimesMs.white, ...g.moveTimesMs.black] : [];
	return (
		g.whiteId !== g.blackId &&
		Number.isFinite(g.moves) &&
		g.moves >= 0 &&
		(g.durationMs === null || (Number.isFinite(g.durationMs) && g.durationMs >= 0)) &&
		times.every((t) => Number.isFinite(t) && t >= 0)
	);
}

function summariseAccuracy(values: readonly number[]): AccuracySummary {
	if (values.length === 0) return { games: 0, mean: null, min: null, max: null };
	let sum = 0;
	let min = Infinity;
	let max = -Infinity;
	for (const v of values) {
		sum += v;
		if (v < min) min = v;
		if (v > max) max = v;
	}
	return { games: values.length, mean: sum / values.length, min, max };
}

function statsFor(
	userId: number,
	games: readonly FinalistGame[],
	shortMoves: number,
	shortMs: number,
	pairMinGames: number
): FinalistStats {
	const opponents = new Map<number, number>();
	const tournaments = new Set<string>();
	const shortWins = new Map<number, string[]>();
	const times: number[] = [];
	const accuracies: number[] = [];
	for (const g of games) {
		const white = g.whiteId === userId;
		const opponent = white ? g.blackId : g.whiteId;
		tournaments.add(g.tournamentId);
		opponents.set(opponent, (opponents.get(opponent) ?? 0) + 1);
		const won = g.result === (white ? 'white' : 'black');
		const short = g.moves < shortMoves || (g.durationMs !== null && g.durationMs < shortMs);
		if (won && short) {
			const list = shortWins.get(opponent);
			if (list) list.push(g.id);
			else shortWins.set(opponent, [g.id]);
		}
		if (g.moveTimesMs) times.push(...(white ? g.moveTimesMs.white : g.moveTimesMs.black));
		const acc = white ? g.accuracy?.white : g.accuracy?.black;
		if (acc !== undefined && Number.isFinite(acc)) accuracies.push(acc);
	}
	const ranked: OpponentCount[] = [...opponents]
		.map(([opponentId, count]) => ({ opponentId, games: count }))
		.sort((a, b) => b.games - a.games || byId(a.opponentId, b.opponentId));
	const top = ranked[0] ?? null;
	const mean = times.length > 0 ? times.reduce((s, t) => s + t, 0) / times.length : null;
	const variance =
		mean === null
			? null
			: times.reduce((s, t) => s + (t - mean) * (t - mean), 0) / times.length;
	return {
		userId,
		games: games.length,
		tournaments: tournaments.size,
		repeatedOpponents: ranked.filter((o) => o.games >= pairMinGames),
		mostFrequentOpponent: top,
		mostFrequentShare: top && games.length > 0 ? top.games / games.length : 0,
		shortWins: [...shortWins]
			.map(([loserId, gameIds]) => ({ loserId, gameIds: [...gameIds].sort(cmp) }))
			.sort((a, b) => b.gameIds.length - a.gameIds.length || byId(a.loserId, b.loserId)),
		moveTimeCount: times.length,
		moveTimeMeanMs: mean,
		moveTimeVarianceMs2: variance,
		accuracy: summariseAccuracy(accuracies)
	};
}

/** Report inputs for the owner: concentration, repeat pairings, short wins, timing, overlaps. */
export function finalistStats(input: FinalistInput): FinalistReport {
	const shortMoves = input.shortMoves ?? 10;
	const shortMs = input.shortMs ?? 30_000;
	const pairMinGames = input.pairMinGames ?? 3;
	const skipped: string[] = [];
	const games = input.games.filter((g) => {
		const ok = validGame(g);
		if (!ok) skipped.push(g.id);
		return ok;
	});
	const finalists = [...new Set(input.finalists)].sort(byId);

	const opponentsOf = new Map<number, Set<number>>();
	const stats: FinalistStats[] = finalists.map((userId) => {
		const mine = games.filter((g) => g.whiteId === userId || g.blackId === userId);
		opponentsOf.set(
			userId,
			new Set(mine.map((g) => (g.whiteId === userId ? g.blackId : g.whiteId)))
		);
		return statsFor(userId, mine, shortMoves, shortMs, pairMinGames);
	});

	const hashesOf = new Map<number, Set<string>>();
	for (const s of input.sessionNets) {
		const set = hashesOf.get(s.userId);
		if (set) set.add(s.hash);
		else hashesOf.set(s.userId, new Set([s.hash]));
	}

	const commonOpponents: CommonOpponents[] = [];
	const sessionOverlaps: SessionOverlap[] = [];
	for (let i = 0; i < finalists.length; i++) {
		for (let j = i + 1; j < finalists.length; j++) {
			const a = finalists[i];
			const b = finalists[j];
			if (a === undefined || b === undefined) continue;
			const oa = opponentsOf.get(a) ?? new Set<number>();
			const ob = opponentsOf.get(b) ?? new Set<number>();
			const common = [...oa].filter((o) => ob.has(o) && o !== a && o !== b).sort(byId);
			if (common.length > 0) commonOpponents.push({ a, b, opponentIds: common });
			const ha = hashesOf.get(a) ?? new Set<string>();
			const hb = hashesOf.get(b) ?? new Set<string>();
			const shared = [...ha].filter((h) => hb.has(h)).sort(cmp);
			if (shared.length > 0) sessionOverlaps.push({ a, b, sharedHashes: shared });
		}
	}
	return {
		finalists: stats,
		commonOpponents,
		sessionOverlaps,
		skippedGameIds: skipped.sort(cmp)
	};
}
