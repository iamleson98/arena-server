import type { ActiveAnnouncement } from '../participation/announcements.ts';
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

/** How fresh the Lichess-derived numbers are (F6): shown on every page that has them. */
export interface DataAge {
	/** False when the sync health could not be read: treat the data as stale. */
	available: boolean;
	/** Sync lag past three times a job's cadence, or the health unreadable. */
	stale: boolean;
	/** `running`, `disabled`, `lock_held` or `stopped` (this process). */
	state: string;
	/** Age of the last successful live fetch; null before the first. */
	lagMs: number | null;
	lanePausedUntil: number | null;
	/** When the official standings were last recomputed; null before the first. */
	standingsComputedAt: number | null;
	/** When the live projection was last computed (live and closing seasons only). */
	liveComputedAt: number | null;
}

export interface PlayerRef {
	/** Lowercase Lichess id: the profile route key. */
	userId: string;
	username: string;
	title: string | null;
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
	band: string | null;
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

export interface ConditionView {
	/** `team_member`, `allow_list`, `min_account_age_days`, `min_rated_games`, `min_rating`, `max_rating`, `titled_only`. */
	key: string;
	value: number | null;
}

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

export interface HomeModel {
	serverNow: number;
	banner: SeasonBanner;
	pointsDen: number | null;
	podiumPreview: PodiumPreview;
	/** Top 10: the live projection while one runs, else the official rows. */
	topRows: RankedPlayer[];
	/** Running first, then upcoming; at most 6. */
	nextTournaments: TournamentCard[];
	sponsors: PublicSponsors;
	announcements: ActiveAnnouncement[];
	champions: ChampionSeason[];
	counts: HomeCounts;
	data: DataAge;
}

export interface BandView {
	key: string;
	min: number;
	max: number | null;
	/** Active participants in the band. */
	count: number;
}

export interface StandingsRow extends PlayerRef {
	/** Official rank (finished, finalised tournaments only). */
	rank: number;
	/** Rank inside the selected band, null without a band filter. */
	bandRank: number | null;
	band: string | null;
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
	bands: BandView[];
	band: string | null;
	q: string;
	paging: Paging;
	/** The projection is current: rows may carry `projection`. */
	live: { computedAt: number; provisionalTournamentIds: string[] } | null;
	data: DataAge;
}

// ---- tournaments ----

export interface TournamentListModel {
	serverNow: number;
	season: SeasonSummary | null;
	items: TournamentCard[];
	paging: Paging;
	/** Perfs present in the season, for the filter chips. */
	perfs: string[];
	counts: Record<TournamentPhase, number>;
	data: DataAge;
}

export interface TournamentResultRow extends PlayerRef {
	/** Lichess's rank, never re-sorted. */
	rank: number;
	score: number;
	performance: number | null;
	rating: number | null;
	gamesPlayed: number | null;
	played: boolean;
	/** This row is the authoritative final result. */
	final: boolean;
	/** Season points earned here (exact numerator over `pointsDen`); null when not (yet) scored. */
	pointsNum: number | null;
	points: number | null;
	/** Counted toward the player's season total; null when not scored. */
	counted: boolean | null;
	/** Why it did not count (`beyond_best_n`, `weekly_cap`, `not_active`...); null when it did or is unscored. */
	notCountedReason: string | null;
}

export interface TournamentModel {
	serverNow: number;
	tournament: TournamentCard & { conditions: ConditionView[] };
	pointsDen: number | null;
	/** Every mirrored row is final: otherwise the results are provisional (live). */
	final: boolean;
	results: TournamentResultRow[];
	paging: Paging;
	/** Newest mirror write of these results. */
	resultsFetchedAt: number | null;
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

export interface PlayerModel extends PlayerRef {
	serverNow: number;
	lichessUrl: string;
	/** Rating per perf (current, from the last profile sync). */
	ratings: { perf: string; rating: number }[];
	joinedAt: number | null;
	season: {
		seasonId: string;
		seasonName: string;
		band: string | null;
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
	lanePausedUntil: number | null;
	/** `valid`, `absent`, `expired`, `unknown`... as the organizer token provider reports it. */
	tokenStatus: string;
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
	blockedTournaments: { tournamentId: string; reason: string; at: number }[];
	finalizeFailures: { tournamentId: string; attempts: number; lastError: string | null }[];
	gamesBacklog: number;
	oldestUnfinalizedAgeMs: number | null;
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

export interface AdminParticipantRow extends PlayerRef {
	status: string;
	reason: string | null;
	band: string | null;
	ratingAtJoin: number | null;
	ratingPeak90: number | null;
	joinedAt: number;
	rulesVersionAccepted: string | null;
	rulesAcceptedAt: number | null;
	disabled: boolean;
	tosViolation: boolean;
	profileSyncedAt: number | null;
	inTeam: boolean;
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

export interface AdminTournamentRow {
	id: string;
	lichessId: string;
	name: string;
	kind: 'arena' | 'swiss';
	clock: string;
	perf: string | null;
	status: string;
	startsAt: number;
	finishedAt: number | null;
	createdByPortal: boolean;
	bracketCap: number | null;
	fieldSize: number | null;
	resultRows: number;
	finalRows: number;
	lastFinalSyncAt: number | null;
	/** The organizer intent that made or last changed it (null for one created outside the portal). */
	intent: {
		id: string;
		kind: string;
		status: string;
		attempts: number;
		lastError: string | null;
		updatedAt: number;
	} | null;
}

export interface AdminTournamentsModel {
	serverNow: number;
	seasonId: string;
	tournaments: AdminTournamentRow[];
	/** Creation intents that did not produce a mirrored tournament yet (planned, sent, failed). */
	openIntents: {
		id: string;
		kind: string;
		status: string;
		attempts: number;
		lastError: string | null;
		createdAt: number;
		updatedAt: number;
	}[];
}

export interface AdminAuditModel {
	serverNow: number;
	rows: AuditRowView[];
	paging: { page: number; pageSize: number; hasMore: boolean };
}

export type AuditVerdict =
	| { ok: true; checked: number; lastSeq: number | null }
	| { ok: false; checked: number; badSeq: number; reason: 'prev_hash' | 'hash' };

export interface FlagReportRow extends PlayerRef {
	id: string;
	seasonId: string;
	note: string;
	/** `open`, `false_positive`, `confirmed`. */
	status: string;
	createdBy: string;
	createdAt: number;
	/** Lichess's current flags on the account (not ours to clear). */
	disabled: boolean;
	tosViolation: boolean;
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
	/** Per finished season tournament: do the mirrored results look authoritative? */
	reconciliation: {
		tournamentId: string;
		name: string;
		resultRows: number;
		finalRows: number;
		lastFinalSyncAt: number | null;
		issues: ('no_results' | 'results_not_final' | 'no_final_sync')[];
	}[];
}

export interface FinalistRow extends PlayerRef {
	rank: number;
	pointsNum: number;
	points: number;
	accountCreatedAt: number | null;
	disabled: boolean;
	tosViolation: boolean;
	profileSyncedAt: number | null;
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
