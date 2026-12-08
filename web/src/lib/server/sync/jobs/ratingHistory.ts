import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { ratingHistorySnapshot, season, tournament, tournamentResult } from '../../db/schema.ts';
import type { RatingHistory } from '../../lichess/schemas.ts';
import { setJson } from '../state.ts';
import type { JobDefinition } from '../types.ts';
import { RECOMPUTE_FLAG_PREFIX } from './userProfiles.ts';

const SNAPSHOT_MAX_AGE_MS = 6 * 3_600_000;
const USERS_PER_RUN = 60;

export const normalisePerf = (name: string): string =>
	name.replace(/[^a-z0-9]/gi, '').toLowerCase();

/**
 * Peak rating of one perf since `sinceMs` (UTC). The last point before the start counts too (the
 * rating the player held when the season began). Points are `[year, month 0-11, day, rating]`.
 */
export function peakSince(
	history: RatingHistory,
	perf: string,
	sinceMs: number
): { peak: number; hash: string } | undefined {
	const wanted = normalisePerf(perf);
	const entry = history.find((h) => normalisePerf(h.name) === wanted);
	if (!entry) return undefined;
	const dated = entry.points.map(([y, m, d, rating]) => ({ at: Date.UTC(y, m, d), rating }));
	const inside = dated.filter((p) => p.at >= sinceMs);
	const before = dated.filter((p) => p.at < sinceMs).sort((a, b) => b.at - a.at)[0];
	const relevant = before ? [before, ...inside] : inside;
	if (relevant.length === 0) return undefined;
	return {
		peak: Math.max(...relevant.map((p) => p.rating)),
		hash: createHash('sha256').update(JSON.stringify(relevant)).digest('hex')
	};
}

/**
 * Peak-rating snapshots (D-26) for players who have a result in a rating-capped tournament
 * (`tournament.bracket_cap`), at most 60 players per run, stalest first.
 */
export const ratingHistoryJob: JobDefinition = {
	name: 'rating_history',
	cadenceMs: 15 * 60_000,
	onDemand: true,
	budgetMs: 10 * 60_000,
	async run({ db, client, signal, now }) {
		const seasons = db.select().from(season).where(ne(season.status, 'final')).all();
		const work: { seasonId: string; startsAt: number; userId: string; perfs: Set<string> }[] =
			[];
		for (const s of seasons) {
			const capped = db
				.select({ id: tournament.id, perf: tournament.perf })
				.from(tournament)
				.where(and(eq(tournament.seasonId, s.id), isNotNull(tournament.bracketCap)))
				.all()
				.flatMap((t) => (t.perf ? [{ id: t.id, perf: t.perf }] : []));
			if (capped.length === 0) continue;
			const byUser = new Map<string, Set<string>>();
			const results = db
				.select({
					userId: tournamentResult.userId,
					tournamentId: tournamentResult.tournamentId
				})
				.from(tournamentResult)
				.where(
					inArray(
						tournamentResult.tournamentId,
						capped.map((c) => c.id)
					)
				)
				.all();
			for (const r of results) {
				const perf = capped.find((c) => c.id === r.tournamentId)?.perf;
				if (!perf) continue;
				const perfs = byUser.get(r.userId) ?? new Set<string>();
				perfs.add(perf);
				byUser.set(r.userId, perfs);
			}
			for (const [userId, perfs] of byUser) {
				work.push({ seasonId: s.id, startsAt: s.startsAt, userId, perfs });
			}
		}
		const fetchedAt = new Map<string, number>();
		for (const row of db.select().from(ratingHistorySnapshot).all()) {
			const key = `${row.seasonId}:${row.userId}`;
			fetchedAt.set(key, Math.min(fetchedAt.get(key) ?? Infinity, row.fetchedAt));
		}
		const due = work
			.filter((w) => {
				const last = fetchedAt.get(`${w.seasonId}:${w.userId}`);
				return last === undefined || now() - last >= SNAPSHOT_MAX_AGE_MS;
			})
			.sort(
				(a, b) =>
					(fetchedAt.get(`${a.seasonId}:${a.userId}`) ?? 0) -
					(fetchedAt.get(`${b.seasonId}:${b.userId}`) ?? 0)
			)
			.slice(0, USERS_PER_RUN);
		if (due.length === 0) return { items: 0, skipped: true };
		const history = new Map<string, RatingHistory>();
		let items = 0;
		const touched = new Set<string>();
		for (const w of due) {
			let entries = history.get(w.userId);
			if (!entries) {
				entries = await client.ratingHistory(w.userId, { priority: 'profiles', signal });
				history.set(w.userId, entries);
			}
			const at = now();
			db.transaction((tx) => {
				for (const perf of w.perfs) {
					const found = peakSince(entries, perf, w.startsAt);
					if (!found) continue;
					tx.insert(ratingHistorySnapshot)
						.values({
							id: crypto.randomUUID(),
							seasonId: w.seasonId,
							userId: w.userId,
							perf,
							peakRating: found.peak,
							sourceHash: found.hash,
							fetchedAt: at
						})
						.onConflictDoUpdate({
							target: [
								ratingHistorySnapshot.seasonId,
								ratingHistorySnapshot.userId,
								ratingHistorySnapshot.perf
							],
							set: { peakRating: found.peak, sourceHash: found.hash, fetchedAt: at }
						})
						.run();
					items++;
					touched.add(w.seasonId);
				}
			});
		}
		// A snapshot settles a pending bracket result: the season's tables must be recomputed.
		for (const seasonId of touched) {
			const at = now();
			setJson(db, `${RECOMPUTE_FLAG_PREFIX}rating:${seasonId}`, { at, seasonId }, at);
		}
		return { items };
	}
};
