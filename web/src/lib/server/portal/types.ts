import type { PerfName } from '../arena/types.ts';
import type { FinalistStats, SessionOverlap, CommonOpponents } from '../season/index.ts';
import type { SeasonOverview } from '../seasons/service.ts';
import type { PublicSponsors } from '../sponsors/service.ts';
import type { SyncHealth } from '../sync/health.ts';

// The contract between the portal read models and the pages. Everything here is JSON-safe:
// numbers, strings, booleans, arrays, objects and null (no undefined, Date, Map or NaN); times are
// UTC ms; points are an exact numerator over `pointsDen` plus the display number
// (`displayPoints`). Every model carries `serverNow` so ages and countdowns use the server clock.

export interface Paging {
	/** 1-based. */
	page: number;
	pageSize: number;
	total: number;
}

/** How fresh the derived numbers are (F6): shown on every page that has them. */
export interface DataAge {
	/** False when the sync health could not be read: treat the data as stale. */
	available: boolean;
	/** Sync lag past three times a job's cadence, or the health unreadable. */
	stale: boolean;
	/** `running`, `disabled`, `lock_held` or `stopped` (this process). */
	state: string;
	/** When the official standings were last recomputed; null before the first. */
	standingsComputedAt: number | null;
	/** When the live projection was last computed (live and closing seasons only). */
	liveComputedAt: number | null;
}

/** How a player appears publicly: the display name only (also the profile route key). */
export interface PlayerRef {
	name: string;
}

/** Admin pages also carry the user id (the key of every admin action on the player). */
export interface AdminPlayerRef extends PlayerRef {
	userId: number;
}

export type SeasonStatus = 'scheduled' | 'live' | 'closing' | 'review' | 'final';

export interface SeasonSummary {
	id: string;
	name: string;
	status: SeasonStatus;
	startsAt: number;
	endsAt: number;
	frozenAt: number | null;
	reviewEndsAt: number | null;
	registration: 'open' | 'approval' | 'invite_only';
	rulesVersion: string | null;
	perfs: string[];
}

/** i18n key suffix of the countdown caption (DESIGN section 4, home hero). */
export type CountdownLabel = 'starts_in' | 'ends_in' | 'closing' | 'results_in' | 'final';

export interface SeasonBanner {
	serverNow: number;
	/** Null when no season exists yet. */
	season: SeasonSummary | null;
	/** Elapsed share of the season window, 0 to 1. */
	progress: number;
	/** `target` is the instant the countdown runs to; null when there is nothing to count down to. */
	countdown: { label: CountdownLabel; target: number | null } | null;
}

// ---- standings ----

/** One row of a ranking shown on the home page: the live rank when a projection exists. */
export interface RankedPlayer extends PlayerRef {
	/** Rank shown: the projection's while a season is live or closing, else the official one. */
	rank: number;
	/** Official rank; null for someone the official standings do not rank yet. */
	officialRank: number | null;
	pointsNum: number;
	/** `pointsNum / pointsDen`, for display only. */
	points: number;
	countedCount: number;
	/** The points include a running or not yet final tournament. */
	provisional: boolean;
	/** `officialRank - rank` (positive = climbed since the last official computation); null when unknown. */
	rankDelta: number | null;
}

export interface PodiumPreview {
	/** True for everything but a final season's trophies. */
	provisional: boolean;
	source: 'final' | 'live' | 'official' | 'none';
	places: (RankedPlayer & { place: number; shared: boolean })[];
}

export type TournamentPhase = 'upcoming' | 'running' | 'finished' | 'cancelled';

export interface TournamentCard {
	/** Our id (route key) and Lichess's. */
	id: string;
	lichessId: string;
	lichessUrl: string;
	name: string;
	kind: 'arena' | 'swiss';
	/** `limit seconds + increment seconds`, e.g. `180+2`. */
	clock: string;
	perf: string | null;
	phase: TournamentPhase;
	startsAt: number;
	/** Arena: start plus its length; swiss: the finish once known; null otherwise. */
	endsAt: number | null;
	minutes: number | null;
	rounds: number | null;
	/** Mirrored result rows (players seen so far); 0 before the first fetch. */
	playersCount: number;
	/** False for a tournament created outside the portal: listed, scores 0 (F4). */
	scores: boolean;
	bracketCap: number | null;
}

export interface HomeCounts {
	participants: number;
	upcoming: number;
	running: number;
	finished: number;
}

export interface Champion extends PlayerRef {
	rank: number;
	shared: boolean;
	/** Final season points; null when the standings row is gone. */
	points: number | null;
	awardedAt: number;
}

export interface ChampionSeason {
	seasonId: string;
	seasonName: string;
	endsAt: number;
	places: Champion[];
}

/** The home page's own data; the season banner and announcement come with the layout's shell. */
export interface HomeModel {
	serverNow: number;
	pointsDen: number | null;
	podiumPreview: PodiumPreview;
	/** Top 10: the live projection while one runs, else the official rows. */
	topRows: RankedPlayer[];
	/** Running first, then upcoming; at most 6. */
	nextTournaments: TournamentCard[];
	sponsors: PublicSponsors;
	champions: ChampionSeason[];
	counts: HomeCounts;
	data: DataAge;
}

export interface StandingsRow extends PlayerRef {
	/** Official rank (finished, finalised tournaments only). */
	rank: number;
	pointsNum: number;
	points: number;
	countedCount: number;
	firstPlaces: number;
	podiums: number;
	/** Ranks of the counted tournaments, best first (at most 8). */
	bestRanks: number[];
	/** The live projection columns (null when no projection covers this player). */
	projection: {
		rank: number;
		pointsIfEndedNowNum: number;
		pointsIfEndedNow: number;
		provisionalDeltaNum: number;
		provisional: boolean;
	} | null;
}

export interface StandingsModel {
	serverNow: number;
	season: SeasonSummary | null;
	pointsDen: number | null;
	rows: StandingsRow[];
	q: string;
	paging: Paging;
	/** The projection is current: rows may carry `projection`. */
	live: { computedAt: number; provisionalTournamentIds: string[] } | null;
	data: DataAge;
}

// ---- player ----

export interface PlayerResult {
	tournamentId: string;
	lichessId: string;
	name: string;
	kind: 'arena' | 'swiss';
	startsAt: number;
	/** Rank used for scoring (after exclusions); null when unranked. */
	rank: number | null;
	field: number;
	pointsNum: number;
	points: number;
	counted: boolean;
	notCountedReason: string | null;
}

export interface TrophyView {
	seasonId: string;
	seasonName: string;
	rank: number;
	shared: boolean;
	awardedAt: number;
}

export interface PlayerSeasonModel extends PlayerRef {
	serverNow: number;
	joinedAt: number | null;
	season: {
		seasonId: string;
		seasonName: string;
		/** Null while the standings hold no row for them. */
		rank: number | null;
		pointsNum: number;
		points: number;
		pointsDen: number;
		countedCount: number;
		results: PlayerResult[];
		computedAt: number | null;
	} | null;
	trophies: TrophyView[];
	data: DataAge;
}

// ---- arena mirror: games, profiles, leaderboards ----

/** Arena's perf names; also the leaderboard route key. */
export type PerfSlug = PerfName;

/** How fresh a mirror is, from its sync job's health (stale at three times its cadence). */
export interface MirrorHealth {
	stale: boolean;
	/** `now - last success`; null before the first success. */
	lagMs: number | null;
}

/** One side of a mirrored game: the portal name (null once erased) and arena's rating change. */
export interface ReplaySide {
	name: string | null;
	/** Display rating before the game, and `after - before`; null unless the rating was applied. */
	rating: number | null;
	delta: number | null;
}

/** A finished game from the mirror, as the replay page shows it. */
export interface ReplayModel {
	id: string;
	/** UCI, one per ply. */
	moves: string[];
	/** Centiseconds; `clk[i]` is the mover's clock after ply `i + 1`. */
	clk: number[];
	init: number;
	inc: number;
	rated: boolean;
	perf: PerfSlug | null;
	status: string;
	result: string;
	startMs: number;
	endMs: number;
	white: ReplaySide;
	black: ReplaySide;
}

export interface PlayerRatingView {
	perf: PerfSlug;
	rating: number;
	rd: number;
	provisional: boolean;
	games: number;
	lastMs: number;
}

/** A perf's rating after each rated game, oldest first (at most `HISTORY_POINTS`). */
export interface RatingHistory {
	perf: PerfSlug;
	points: { endMs: number; rating: number }[];
}

export interface PlayerGameView {
	id: string;
	endMs: number;
	color: 'w' | 'b';
	/** The opponent's portal name; null once erased. */
	opponent: string | null;
	perf: PerfSlug | null;
	rated: boolean;
	init: number;
	inc: number;
	status: string;
	/** From this player's side. */
	outcome: 'win' | 'loss' | 'draw' | 'none';
	ratingAfter: number | null;
	delta: number | null;
}

/** The public profile: arena ratings, history, the game list (keyset pages) and trophies. */
export interface PlayerModel extends PlayerRef {
	serverNow: number;
	ratings: PlayerRatingView[];
	history: RatingHistory[];
	games: PlayerGameView[];
	/** The `before` cursor of the next page (`<end_ms>.<id>`); null on the last page. */
	nextBefore: string | null;
	/** The page shows games older than a cursor (not the first page). */
	paged: boolean;
	trophies: TrophyView[];
	mirror: MirrorHealth;
}

export interface LeaderboardRow extends PlayerRef {
	rank: number;
	rating: number;
	rd: number;
	games: number;
	lastMs: number;
}

export interface LeaderboardModel {
	serverNow: number;
	perf: PerfSlug;
	rows: LeaderboardRow[];
	/** Arena's `updated_ms` and filters; null before the first mirror of this perf. */
	meta: { updatedMs: number; minGames: number; maxRd: number; activeDays: number } | null;
	mirror: MirrorHealth;
}

// ---- rules and champions ----

export interface RulesView {
	version: string;
	textVi: string;
	textEn: string;
	changelog: string;
	effectiveAt: number;
	material: boolean;
}

export interface RulesModel {
	serverNow: number;
	/** In force now; null before the first published version. */
	current: RulesView | null;
	/** The requested version (the current one when none was asked); null when unknown or not effective yet. */
	selected: RulesView | null;
	/** Versions already in force, newest first, without the texts. */
	versions: { version: string; effectiveAt: number; material: boolean; changelog: string }[];
}

export interface ChampionsModel {
	serverNow: number;
	seasons: ChampionSeason[];
}

// ---- admin (callers enforce auth and step-up) ----

export interface AuditRowView {
	seq: number;
	at: number;
	actor: string;
	action: string;
	target: string | null;
	payload: Record<string, unknown>;
}

export interface AdminSyncSummary {
	available: boolean;
	state: string;
	message: string;
	jobs: {
		name: string;
		enabled: boolean;
		cadenceMs: number;
		lastSuccessAt: number | null;
		lagMs: number | null;
		stale: boolean;
		lastRunStatus: string | null;
		lastError: string | null;
	}[];
	staleJobs: string[];
}

export interface AdminDashboardModel {
	serverNow: number;
	sync: AdminSyncSummary;
	/** Every season that is not final (the newest one when all are). */
	seasons: SeasonOverview[];
	counts: {
		pendingApprovals: number;
		openAppeals: number;
		openFlagReports: number;
		pendingOutbox: number;
		failedOutbox: number;
	};
	recentAudit: AuditRowView[];
}

export interface AdminParticipantRow extends AdminPlayerRef {
	status: string;
	reason: string | null;
	joinedAt: number;
	rulesVersionAccepted: string | null;
	rulesAcceptedAt: number | null;
	disabled: boolean;
	rank: number | null;
	points: number | null;
	openFlagReports: number;
}

export interface AdminParticipantsModel {
	serverNow: number;
	seasonId: string;
	rows: AdminParticipantRow[];
	paging: Paging;
	/** Participants per status (whole season, unfiltered). */
	counts: Record<string, number>;
}

export interface AdminAuditModel {
	serverNow: number;
	rows: AuditRowView[];
	paging: { page: number; pageSize: number; hasMore: boolean };
}

export type AuditVerdict =
	| { ok: true; checked: number; lastSeq: number | null }
	| { ok: false; checked: number; badSeq: number; reason: 'prev_hash' | 'hash' };

export interface FlagReportRow extends AdminPlayerRef {
	id: string;
	seasonId: string;
	note: string;
	/** `open`, `false_positive`, `confirmed`. */
	status: string;
	createdBy: string;
	createdAt: number;
	/** The account is disabled. */
	disabled: boolean;
	participantStatus: string | null;
}

export interface AdminFlagReportsModel {
	serverNow: number;
	rows: FlagReportRow[];
	paging: Paging;
}

export interface AdminSyncDashboardModel {
	serverNow: number;
	health: SyncHealth;
	/** The last five runs of every job, newest first. */
	recentRuns: {
		id: string;
		jobName: string;
		status: string;
		startedAt: number;
		durationMs: number | null;
		items: number;
		failedItems: number;
		pausedMs: number;
		error: string | null;
	}[];
	/** The arena feed mirror: cursor, lag behind the last success and the rejected items. */
	feed: {
		/** The last `seq` mirrored; null before the first page. */
		seq: number | null;
		/** The id of the game at the cursor (the fence against a rewound arena). */
		head: string | null;
		/** Health of the `arena_feed` job; null while this process never registered it. */
		job: SyncHealth['jobs'][number] | null;
		rejectCount: number;
		/** The newest rejects, reason trimmed. */
		rejects: {
			id: number;
			seq: number | null;
			gameId: string | null;
			reason: string;
			at: number;
		}[];
	};
}

export interface FinalistRow extends AdminPlayerRef {
	rank: number;
	pointsNum: number;
	points: number;
	accountCreatedAt: number;
	disabled: boolean;
	stats: FinalistStats;
}

export interface AdminFinalistReportModel {
	serverNow: number;
	seasonId: string;
	frozenAt: number | null;
	pointsDen: number | null;
	finalists: FinalistRow[];
	commonOpponents: CommonOpponents[];
	sessionOverlaps: SessionOverlap[];
	skippedGameIds: string[];
	gamesAnalysed: number;
}
