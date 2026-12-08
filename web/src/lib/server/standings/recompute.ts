import { and, eq, inArray, max } from 'drizzle-orm';
import { season, tournament, tournamentGame, tournamentResult } from '../db/schema.ts';
import {
	liveProjection,
	podium,
	seasonStandings,
	type H2HGame,
	type HeadToHead,
	type Podium,
	type Result,
	type Standings
} from '../season/index.ts';
import { getJson, setJson, type Conn } from '../sync/state.ts';
import { audit } from './audit.ts';
import { loadSeason, type LoadedSeason } from './loader.ts';
import { livePayload, storeLive, storeStandings, type LivePayload } from './writer.ts';

export const SYSTEM_ACTOR = 'system:standings';
/** `sync_state` key of the last podium seen in review, to audit the diff. */
export const podiumKey = (seasonId: string) => `season_podium:${seasonId}`;

/**
 * Season games between two of `userIds` inside counted tournaments, for the head-to-head tie-break.
 * `tournament_game` keeps the player ids as text (the decimal user id).
 */
function loadH2HGames(
	conn: Conn,
	tournamentIds: readonly string[],
	userIds: readonly number[]
): H2HGame[] {
	if (tournamentIds.length === 0 || userIds.length < 2) return [];
	const ids = userIds.map(String);
	return conn
		.select()
		.from(tournamentGame)
		.where(
			and(
				inArray(tournamentGame.tournamentId, [...tournamentIds]),
				inArray(tournamentGame.whiteId, ids),
				inArray(tournamentGame.blackId, ids)
			)
		)
		.all()
		.flatMap((g) =>
			g.result === 'white' || g.result === 'black' || g.result === 'draw'
				? [
						{
							tournamentId: g.tournamentId,
							whiteId: Number(g.whiteId),
							blackId: Number(g.blackId),
							result: g.result
						}
					]
				: []
		);
}

/** The podium of the given official standings; games are only read when a top-3 tie needs them. */
export function seasonPodium(
	conn: Conn,
	loaded: LoadedSeason,
	standings: Standings,
	playoff?: HeadToHead
): Podium {
	const first = podium(standings, loaded.config, loaded.window, { playoff });
	if (first.ties.length === 0) return first;
	const counted = standings.tournaments.filter((t) => t.gate === null).map((t) => t.tournamentId);
	const tied = first.ties.flatMap((t) => t.userIds);
	return podium(standings, loaded.config, loaded.window, {
		playoff,
		games: loadH2HGames(conn, counted, tied)
	});
}

const podiumSummary = (p: Podium) => ({
	places: p.places.map((x) => ({ place: x.place, userId: x.userId })),
	ties: p.ties.map((t) => ({ place: t.sharedPlace, userIds: [...t.userIds] }))
});

/** In review every recompute that moves the provisional podium leaves an audit entry. */
function auditPodiumDiff(
	conn: Conn,
	loaded: LoadedSeason,
	standings: Standings,
	now: number,
	actor: string
): boolean {
	const next = podiumSummary(seasonPodium(conn, loaded, standings));
	const key = podiumKey(loaded.row.id);
	const previous = getJson<ReturnType<typeof podiumSummary>>(conn, key) ?? null;
	if (previous !== null && JSON.stringify(previous) === JSON.stringify(next)) return false;
	setJson(conn, key, next, now);
	audit(conn, {
		at: now,
		actor,
		action: 'podium.provisional_changed',
		target: loaded.row.id,
		payload: { from: previous, to: next }
	});
	return true;
}

export type RecomputeResult =
	| { ok: true; loaded: LoadedSeason; standings: Standings; podiumChanged: boolean }
	| { ok: false; error: 'unknown_season' | 'invalid_input'; detail?: string };

/** The scoring step on its own (pure), so a job can yield between load, score and write. */
export function scoreLoaded(loaded: LoadedSeason): Result<Standings> {
	return seasonStandings(loaded.input);
}

/**
 * The write step: replaces the season's rows and, in review, audits the podium diff. Run it in a
 * transaction (together with whatever else must commit with it).
 */
export function persistStandings(
	conn: Conn,
	loaded: LoadedSeason,
	standings: Standings,
	now: number,
	actor: string = SYSTEM_ACTOR
): boolean {
	storeStandings(conn, loaded.row.id, standings, now);
	return loaded.status === 'review'
		? auditPodiumDiff(conn, loaded, standings, now, actor)
		: false;
}

/**
 * The write step of the recompute JOB, which loaded and scored in earlier steps: it stores the
 * numbers only if the season is not final and its standings revision is still the one that was
 * loaded. Anything that wrote the standings meanwhile (a disqualification, a reinstatement, an
 * exit, an approval, the final) moved the revision, and what was computed is stale: nothing is
 * written, no audit row is made, and the caller marks the season dirty again.
 */
export function persistIfCurrent(
	conn: Conn,
	loaded: LoadedSeason,
	standings: Standings,
	now: number,
	actor: string = SYSTEM_ACTOR
): 'written' | 'stale' {
	const current = conn
		.select({ status: season.status, rev: season.standingsRev })
		.from(season)
		.where(eq(season.id, loaded.row.id))
		.get();
	if (!current || current.status === 'final' || current.rev !== loaded.row.standingsRev) {
		return 'stale';
	}
	persistStandings(conn, loaded, standings, now, actor);
	return 'written';
}

/**
 * Standings from the mirror (never from `season_standing`), replacing the season's rows. Run it
 * inside the transaction that also clears the flags it consumes.
 */
export function recomputeSeason(
	conn: Conn,
	seasonId: string,
	now: number,
	actor: string = SYSTEM_ACTOR
): RecomputeResult {
	const loaded = loadSeason(conn, seasonId);
	if (!loaded) return { ok: false, error: 'unknown_season' };
	const result = scoreLoaded(loaded);
	if (!result.ok) {
		return {
			ok: false,
			error: 'invalid_input',
			detail: result.errors.map((e) => e.message).join('; ')
		};
	}
	const podiumChanged = persistStandings(conn, loaded, result.value, now, actor);
	return { ok: true, loaded, standings: result.value, podiumChanged };
}

/** The projection step (read only): running tournaments at their current rank. */
export function projectLive(conn: Conn, loaded: LoadedSeason, now: number): LivePayload | null {
	const result = liveProjection({ ...loaded.input, now });
	if (!result.ok) return null;
	const newest = conn
		.select({ at: max(tournamentResult.fetchedAt) })
		.from(tournamentResult)
		.innerJoin(tournament, eq(tournament.id, tournamentResult.tournamentId))
		.where(
			and(
				eq(tournament.seasonId, loaded.row.id),
				eq(tournament.status, 'started'),
				eq(tournamentResult.final, false)
			)
		)
		.get();
	return livePayload(loaded.row.id, result.value, now, newest?.at ?? null);
}

/** Official standings plus running tournaments at their current rank; writes only `season_live`. */
export function refreshLive(conn: Conn, seasonId: string, now: number): LivePayload | null {
	const loaded = loadSeason(conn, seasonId);
	if (!loaded) return null;
	const payload = projectLive(conn, loaded, now);
	if (payload) storeLive(conn, payload);
	return payload;
}
