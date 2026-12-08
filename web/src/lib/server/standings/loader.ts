import { and, eq, lt, sql } from 'drizzle-orm';
import {
	appeal,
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
	type ResultInput,
	type ScoringInput,
	type SeasonConfig,
	type SeasonState,
	type SeasonWindow,
	type Standings,
	type TournamentFacts,
	type TournamentInput
} from '../season/index.ts';
import type { Conn } from '../sync/state.ts';

export type SeasonRow = typeof season.$inferSelect;

/** `lichess_snapshot.kind` of a tournament's final results: its newest one is the last final re-sync. */
const FINAL_SNAPSHOT_KIND = 'tournament_final';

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
			.where(eq(lichessSnapshot.kind, FINAL_SNAPSHOT_KIND))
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
	const participants: ParticipantInput[] = conn
		.select({
			userId: seasonParticipant.userId,
			status: seasonParticipant.status,
			joinedAt: seasonParticipant.joinedAt,
			disabled: user.disabled
		})
		.from(seasonParticipant)
		.innerJoin(user, eq(user.id, seasonParticipant.userId))
		.where(eq(seasonParticipant.seasonId, seasonId))
		.all()
		.map((p) => ({
			userId: p.userId,
			status: p.status as ParticipantInput['status'],
			joinedAt: p.joinedAt,
			disabled: p.disabled,
			// No rating source any more: a bracket result waits for its rating (`bracket_pending`).
			ratingHistory: []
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

/** Facts for the lifecycle guards; `standings` is only needed to finalise. */
export function lifecycleFacts(
	row: SeasonRow,
	config: SeasonConfig,
	facts: readonly TournamentFacts[],
	standings: Standings | null,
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
