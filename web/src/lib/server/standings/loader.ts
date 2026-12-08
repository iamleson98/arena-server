import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import {
	appeal,
	ratingHistorySnapshot,
	season,
	seasonParticipant,
	lichessSnapshot,
	tournament,
	tournamentResult,
	user
} from '../db/schema.ts';
import {
	DEFAULT_SEASON_CONFIG,
	bracketPendingCount,
	type LifecycleFacts,
	type ParticipantInput,
	type RatingPoint,
	type ResultInput,
	type ScoringInput,
	type SeasonConfig,
	type SeasonState,
	type SeasonWindow,
	type Standings,
	type TournamentFacts,
	type TournamentInput
} from '../season/index.ts';
import { SNAPSHOT_KIND } from '../sync/jobs/tournamentFinalize.ts';
import type { Conn } from '../sync/state.ts';

export type SeasonRow = typeof season.$inferSelect;

/** Defaults, then the season row's overrides; the season's perfs are the scope unless the config says. */
export function seasonConfig(row: SeasonRow): SeasonConfig {
	const overrides = row.config as Partial<SeasonConfig>;
	return {
		...DEFAULT_SEASON_CONFIG,
		perfScope: row.perfs,
		...overrides,
		registration: row.registration as SeasonConfig['registration']
	};
}

/**
 * The tournaments that can ever matter to a season: portal-created, inside the season and started
 * before `ends_at` (the gate scoring and the lifecycle share). Manual ones score 0 and never load.
 */
const inSeason = (row: SeasonRow) =>
	and(
		eq(tournament.seasonId, row.id),
		eq(tournament.createdByPortal, true),
		lt(tournament.startsAt, row.endsAt)
	);

export interface LoadedTournaments {
	inputs: TournamentInput[];
	facts: TournamentFacts[];
}

/** Tournaments with their finalisation state; cheap enough for the 1 s clock. */
export function loadTournaments(conn: Conn, row: SeasonRow): LoadedTournaments {
	const finalSync = new Map(
		conn
			.select({
				refId: lichessSnapshot.refId,
				at: sql<number>`max(${lichessSnapshot.fetchedAt})`
			})
			.from(lichessSnapshot)
			.where(eq(lichessSnapshot.kind, SNAPSHOT_KIND))
			.groupBy(lichessSnapshot.refId)
			.all()
			.map((s) => [s.refId, s.at])
	);
	const rows = conn
		.select({
			t: tournament,
			hasFinalRows: sql<number>`EXISTS (SELECT 1 FROM tournament_result r WHERE r.tournament_id = ${tournament.id} AND r.final = 1)`
		})
		.from(tournament)
		.where(inSeason(row))
		.all();
	const inputs: TournamentInput[] = [];
	const facts: TournamentFacts[] = [];
	for (const { t, hasFinalRows } of rows) {
		const lastFinalSyncAt = finalSync.get(t.id) ?? null;
		inputs.push({
			id: t.id,
			kind: t.kind as TournamentInput['kind'],
			perf: t.perf ?? '',
			startsAt: t.startsAt,
			finishedAt: t.finishedAt,
			status: t.status as TournamentInput['status'],
			createdByPortal: true,
			bracketCap: t.bracketCap ?? undefined,
			finalized: hasFinalRows === 1 || lastFinalSyncAt !== null,
			fieldOverride: t.fieldSize ?? undefined
		});
		facts.push({
			id: t.id,
			status: t.status as TournamentFacts['status'],
			startsAt: t.startsAt,
			finishedAt: t.finishedAt,
			lastFinalSyncAt
		});
	}
	return { inputs, facts };
}

export interface LoadedSeason {
	row: SeasonRow;
	status: SeasonState;
	config: SeasonConfig;
	window: SeasonWindow;
	input: ScoringInput;
	facts: TournamentFacts[];
}

/**
 * Everything the pure season module needs, read from the mirror only. A result with unknown
 * `games_played` counts as played unless Lichess marked the player absent; a confirmed 0 does not.
 */
export function loadSeason(conn: Conn, seasonId: string): LoadedSeason | undefined {
	const row = conn.select().from(season).where(eq(season.id, seasonId)).get();
	if (!row) return undefined;
	const config = seasonConfig(row);
	const { inputs, facts } = loadTournaments(conn, row);
	const results: ResultInput[] = conn
		.select({
			tournamentId: tournamentResult.tournamentId,
			userId: tournamentResult.userId,
			lichessRank: tournamentResult.lichessRank,
			gamesPlayed: tournamentResult.gamesPlayed,
			absent: tournamentResult.absent,
			rating: tournamentResult.rating
		})
		.from(tournamentResult)
		.innerJoin(tournament, eq(tournament.id, tournamentResult.tournamentId))
		.where(inSeason(row))
		.all()
		.map((r) => ({
			tournamentId: r.tournamentId,
			userId: r.userId,
			lichessRank: r.lichessRank,
			played: !r.absent && (r.gamesPlayed === null || r.gamesPlayed > 0),
			rating: r.rating
		}));
	// The snapshot keeps the peak since season start per perf: one point at the season start.
	const history = new Map<string, RatingPoint[]>();
	for (const s of conn
		.select()
		.from(ratingHistorySnapshot)
		.where(eq(ratingHistorySnapshot.seasonId, seasonId))
		.all()) {
		const list = history.get(s.userId) ?? [];
		list.push({ perf: s.perf, at: row.startsAt, rating: s.peakRating });
		history.set(s.userId, list);
	}
	const participants: ParticipantInput[] = conn
		.select({
			userId: seasonParticipant.userId,
			status: seasonParticipant.status,
			joinedAt: seasonParticipant.joinedAt,
			tosViolation: user.tosViolation,
			disabled: user.disabled
		})
		.from(seasonParticipant)
		.innerJoin(user, eq(user.lichessId, seasonParticipant.userId))
		.where(eq(seasonParticipant.seasonId, seasonId))
		.all()
		.map((p) => ({
			userId: p.userId,
			status: p.status as ParticipantInput['status'],
			joinedAt: p.joinedAt,
			tosViolation: p.tosViolation,
			disabled: p.disabled,
			ratingHistory: history.get(p.userId) ?? []
		}));
	const window = { startsAt: row.startsAt, endsAt: row.endsAt };
	return {
		row,
		status: row.status as SeasonState,
		config,
		window,
		input: {
			config,
			season: window,
			tournaments: inputs,
			results,
			participants,
			exclusions: []
		},
		facts
	};
}

/** Last profile re-check time of each user that has one. */
export function loadProfileChecks(conn: Conn, userIds: readonly string[]): Map<string, number> {
	const checked = new Map<string, number>();
	if (userIds.length === 0) return checked;
	for (const u of conn
		.select({ id: user.lichessId, at: user.lastProfileSyncAt })
		.from(user)
		.where(inArray(user.lichessId, [...userIds]))
		.all()) {
		if (u.at !== null) checked.set(u.id, u.at);
	}
	return checked;
}

/** Facts for the lifecycle guards; `standings` (with the profile checks) is only needed to finalise. */
export function lifecycleFacts(
	row: SeasonRow,
	config: SeasonConfig,
	facts: readonly TournamentFacts[],
	standings: Standings | null,
	profileCheckedAt: ReadonlyMap<string, number> = new Map(),
	openAppeals = 0
): LifecycleFacts {
	return {
		season: {
			startsAt: row.startsAt,
			endsAt: row.endsAt,
			frozenAt: row.frozenAt,
			reviewEndsAt: row.reviewEndsAt
		},
		config,
		tournaments: facts,
		top20Ids: standings ? standings.rows.slice(0, 20).map((r) => r.userId) : [],
		profileCheckedAt,
		standingsCount: standings?.rows.length ?? 0,
		bracketPendingCount: standings ? bracketPendingCount(standings) : 0,
		openAppeals
	};
}

/** Appeals of the season that wait for an answer: the review is not over while one is open. */
export function countOpenAppeals(conn: Conn, seasonId: string): number {
	return conn
		.select({ id: appeal.id })
		.from(appeal)
		.where(and(eq(appeal.seasonId, seasonId), eq(appeal.status, 'open')))
		.all().length;
}
