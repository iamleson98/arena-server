import { eq, inArray, max, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { season, seasonLive, seasonStanding, tournament, user } from '../db/schema.ts';
import { DEFAULT_BANDS, type RatingBand } from '../season/index.ts';
import { currentSeason, syncSummary } from '../standings/api.ts';
import { seasonConfig, type SeasonRow } from '../standings/loader.ts';
import type {
	ConditionView,
	DataAge,
	Paging,
	PlayerRef,
	SeasonStatus,
	SeasonSummary,
	TournamentCard,
	TournamentPhase
} from './types.ts';

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;
const MINUTE_MS = 60_000;

/** A page request clamped to sane bounds: page >= 1, 1 <= pageSize <= max. */
export function pageOf(
	page: number | undefined,
	pageSize: number | undefined,
	fallback = DEFAULT_PAGE_SIZE,
	cap = MAX_PAGE_SIZE
): { page: number; pageSize: number; offset: number } {
	const size = Math.min(cap, Math.max(1, Math.trunc(pageSize ?? fallback) || fallback));
	const current = Math.min(100_000, Math.max(1, Math.trunc(page ?? 1) || 1));
	return { page: current, pageSize: size, offset: (current - 1) * size };
}

export const pagingOf = (window: { page: number; pageSize: number }, total: number): Paging => ({
	page: window.page,
	pageSize: window.pageSize,
	total
});

/** The requested season, or the one the site is about (newest not final, else newest). */
export function pickSeason(db: Db, seasonId?: string): SeasonRow | undefined {
	return seasonId === undefined
		? currentSeason(db)
		: db.select().from(season).where(eq(season.id, seasonId)).get();
}

export const seasonSummary = (row: SeasonRow): SeasonSummary => ({
	id: row.id,
	name: row.name,
	status: row.status as SeasonStatus,
	startsAt: row.startsAt,
	endsAt: row.endsAt,
	frozenAt: row.frozenAt,
	reviewEndsAt: row.reviewEndsAt,
	registration: row.registration as SeasonSummary['registration'],
	rulesVersion: row.rulesVersion,
	perfs: [...row.perfs]
});

/** Sync lag (memoised 2 s) plus the age of the season's computed tables. */
export function dataAge(db: Db, now: number, seasonId: string | null): DataAge {
	const sync = syncSummary(db, now);
	const standings =
		seasonId === null
			? undefined
			: db
					.select({ at: max(seasonStanding.computedAt) })
					.from(seasonStanding)
					.where(eq(seasonStanding.seasonId, seasonId))
					.get();
	const live =
		seasonId === null
			? undefined
			: db
					.select({ at: seasonLive.computedAt })
					.from(seasonLive)
					.where(eq(seasonLive.seasonId, seasonId))
					.get();
	return {
		available: sync.available,
		stale: sync.stale,
		state: sync.state,
		lagMs: sync.liveLagMs,
		lanePausedUntil: sync.lanePausedUntil,
		standingsComputedAt: standings?.at ?? null,
		liveComputedAt: live?.at ?? null
	};
}

/** Public identity of users (Lichess public data only), by lowercase id. */
export function playerRefs(db: Db, ids: readonly string[]): Map<string, PlayerRef> {
	const refs = new Map<string, PlayerRef>();
	const unique = [...new Set(ids)];
	for (let i = 0; i < unique.length; i += 500) {
		for (const u of db
			.select({ id: user.lichessId, username: user.username, title: user.title })
			.from(user)
			.where(inArray(user.lichessId, unique.slice(i, i + 500)))
			.all()) {
			refs.set(u.id, { userId: u.id, username: u.username, title: u.title });
		}
	}
	return refs;
}

/** A ref for an id the mirror does not know: the id stands in for the name. */
export const refOf = (refs: ReadonlyMap<string, PlayerRef>, userId: string): PlayerRef =>
	refs.get(userId) ?? { userId, username: userId, title: null };

export function phaseOf(status: string): TournamentPhase {
	switch (status) {
		case 'created':
			return 'upcoming';
		case 'started':
			return 'running';
		case 'finished':
			return 'finished';
		default:
			return 'cancelled';
	}
}

/** Statuses of a phase, for filtering. */
export const STATUSES_OF: Record<TournamentPhase, readonly string[]> = {
	upcoming: ['created'],
	running: ['started'],
	finished: ['finished'],
	cancelled: ['cancelled', 'terminated']
};

export const lichessUrlOf = (kind: string, lichessId: string): string =>
	`https://lichess.org/${kind === 'swiss' ? 'swiss' : 'tournament'}/${lichessId}`;

export type TournamentRow = typeof tournament.$inferSelect;

export function cardOf(row: TournamentRow, playersCount: number): TournamentCard {
	return {
		id: row.id,
		lichessId: row.lichessId,
		lichessUrl: lichessUrlOf(row.kind, row.lichessId),
		name: row.name,
		kind: row.kind as TournamentCard['kind'],
		clock: row.clock,
		perf: row.perf,
		phase: phaseOf(row.status),
		startsAt: row.startsAt,
		endsAt:
			row.kind === 'arena' && row.minutes !== null
				? row.startsAt + row.minutes * MINUTE_MS
				: row.finishedAt,
		minutes: row.minutes,
		rounds: row.rounds,
		playersCount,
		scores: row.createdByPortal,
		bracketCap: row.bracketCap
	};
}

/** Correlated count of mirrored result rows, usable in a select list. */
export const resultCount = sql<number>`(SELECT count(*) FROM tournament_result r WHERE r.tournament_id = ${tournament.id})`;

const num = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Condition keys (not texts) of a tournament, from what discovery or the organizer stored. */
export function conditionsOf(raw: Record<string, unknown> | null): ConditionView[] {
	if (!raw) return [];
	const out: ConditionView[] = [];
	if (raw.teamMember !== undefined && raw.teamMember !== null)
		out.push({ key: 'team_member', value: null });
	if (raw.allowListed === true || raw.allowList !== undefined)
		out.push({ key: 'allow_list', value: null });
	const age = num(raw.minAccountAgeInDays);
	if (age !== null) out.push({ key: 'min_account_age_days', value: age });
	const games = num(raw.minRatedGames);
	if (games !== null) out.push({ key: 'min_rated_games', value: games });
	const min = num((raw.minRating as { rating?: unknown } | undefined)?.rating);
	if (min !== null) out.push({ key: 'min_rating', value: min });
	const maxRating = num((raw.maxRating as { rating?: unknown } | undefined)?.rating);
	if (maxRating !== null) out.push({ key: 'max_rating', value: maxRating });
	if (raw.onlyTitled === true) out.push({ key: 'titled_only', value: null });
	return out;
}

/** The season's bands (config override or the defaults). */
export const bandsOf = (row: SeasonRow): readonly RatingBand[] =>
	seasonConfig(row).bands ?? DEFAULT_BANDS;
