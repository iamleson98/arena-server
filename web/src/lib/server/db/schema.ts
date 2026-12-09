import { sql } from 'drizzle-orm';
import {
	check,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex
} from 'drizzle-orm/sqlite-core';
import { ARENA_RESULTS, ARENA_STATUSES } from '../arena/types.ts';

// Conventions: snake_case names (drizzle `casing`), text ids (ULID) except `user.id`, an
// integer that is never reused (it is the arena ticket `sub`), times are UTC milliseconds in
// integer `*_at` columns, booleans are 0/1 integers, JSON is text. Derived numbers
// (`season_standing`) are recomputable at any time.

const bool = (name: string) => integer(name, { mode: 'boolean' });
const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();
const inList = (column: string, values: readonly string[]) =>
	sql.raw(`${column} IN (${values.map((v) => `'${v}'`).join(', ')})`);

export const SEASON_STATUSES = ['scheduled', 'live', 'closing', 'review', 'final'] as const;
export const PARTICIPANT_STATUSES = ['pending', 'active', 'removed', 'dq'] as const;
export const TOURNAMENT_KINDS = ['arena', 'swiss'] as const;
export const OUTBOX_STATUSES = ['pending', 'done', 'failed'] as const;
export const APPEAL_STATUSES = ['open', 'accepted', 'rejected', 'withdrawn'] as const;
export const SPONSOR_TIERS = ['title', 'gold', 'silver', 'bronze'] as const;
export const REGISTRATION_MODES = ['open', 'approval', 'invite_only'] as const;
export const SYNC_RUN_STATUSES = ['running', 'ok', 'failed', 'paused'] as const;
/** How a person signs in: Google (OIDC `sub`) or our own email + password (the email). */
export const IDENTITY_PROVIDERS = ['google', 'password'] as const;
export type IdentityProvider = (typeof IDENTITY_PROVIDERS)[number];
/** Single-use links sent by email, and the pending Google sign-up held in a cookie. */
export const ACCOUNT_TOKEN_PURPOSES = [
	'signup',
	'google_signup',
	'change_email',
	'reset_password',
	'guardian_consent'
] as const;
export type AccountTokenPurpose = (typeof ACCOUNT_TOKEN_PURPOSES)[number];
export const OAUTH_PURPOSES = ['signin', 'link'] as const;
export type OAuthPurpose = (typeof OAUTH_PURPOSES)[number];
/** The largest user id: arena tickets carry it as a JSON number (PROTOCOL section 5.2). */
export const MAX_USER_ID = Number.MAX_SAFE_INTEGER;

export const rulesVersion = sqliteTable('rules_version', {
	version: text().primaryKey(),
	textVi: text().notNull(),
	textEn: text().notNull(),
	changelog: text().notNull().default(''),
	effectiveAt: integer().notNull(),
	material: bool('material').notNull().default(false)
});

// AUTOINCREMENT: SQLite never hands out an id again, even after the row is deleted.
export const user = sqliteTable(
	'user',
	{
		id: integer().primaryKey({ autoIncrement: true }),
		/** Public name, chosen at sign-up (NFC, arena rules: `auth/names.ts`); never the Google name. */
		displayName: text().notNull(),
		/** The Latin skeleton of `displayName` (`nameKey`): look-alike names share one key. */
		nameKey: text().notNull().unique(),
		/** `YYYY-MM-DD` as declared at sign-up (16+; a guardian's consent under 18). */
		birthDate: text().notNull(),
		/** The parent or guardian named at sign-up by a player under 18 (`null` for adults). */
		guardianName: text(),
		guardianEmail: text(),
		/** When the guardian confirmed from their emailed link; `null` while it is pending. */
		guardianConsentAt: integer(),
		/** The consent text the guardian confirmed (`GUARDIAN_CONSENT_VERSION`). */
		guardianConsentVersion: text(),
		/** The platform rules accepted at sign-up (`rules_version`), when any were published. */
		rulesVersion: text().references(() => rulesVersion.version),
		rulesAcceptedAt: integer().notNull(),
		disabled: bool('disabled').notNull().default(false),
		createdAt: integer().notNull()
	},
	() => [check('user_id_range_check', sql`id BETWEEN 1 AND ${sql.raw(String(MAX_USER_ID))}`)]
);

/**
 * How a user signs in. `subject` is the Google `sub` or, for `password`, the normalised email
 * (lower case, NFC). One identity per provider per user; a (provider, subject) belongs to one
 * user only. Google identities are never linked by email: only the explicit "link" on `/me`.
 */
export const identity = sqliteTable(
	'identity',
	{
		provider: text().$type<IdentityProvider>().notNull(),
		subject: text().notNull(),
		userId: integer()
			.notNull()
			.references(() => user.id),
		/** The address of this identity: the Google `email` claim, or the sign-in email. */
		email: text(),
		/** When that address was proven (our link, or Google's `email_verified`). */
		emailVerifiedAt: integer(),
		createdAt: integer().notNull()
	},
	(t) => [
		primaryKey({ columns: [t.provider, t.subject] }),
		uniqueIndex('identity_user_provider').on(t.userId, t.provider),
		index('identity_email_idx').on(t.email),
		check('identity_provider_check', inList('provider', IDENTITY_PROVIDERS))
	]
);

/** The scrypt hash of a password identity: `scrypt$N$r$p$salt$key` (base64url), see auth/password.ts. */
export const passwordCredential = sqliteTable('password_credential', {
	userId: integer()
		.primaryKey()
		.references(() => user.id),
	hash: text().notNull(),
	updatedAt: integer().notNull()
});

/**
 * Single-use tokens: only the SHA-256 of the token is stored. `signup` and `change_email` links
 * prove an address, `reset_password` sets a new password (all sessions revoked), and
 * `google_signup` holds a verified Google identity (from its own cookie) until the person
 * chooses a display name, and `guardian_consent` is the link a minor's parent or guardian
 * confirms their consent with.
 */
export const accountToken = sqliteTable(
	'account_token',
	{
		id: text().primaryKey(), // SHA-256 of the token, never the token
		purpose: text().$type<AccountTokenPurpose>().notNull(),
		userId: integer().references(() => user.id), // null for the sign-up purposes
		email: text().notNull(), // the address the link was sent to (or Google's)
		subject: text(), // the Google `sub` of a `google_signup`
		createdAt: integer().notNull(),
		expiresAt: integer().notNull(),
		usedAt: integer()
	},
	(t) => [
		check('account_token_purpose_check', inList('purpose', ACCOUNT_TOKEN_PURPOSES)),
		index('account_token_expires_idx').on(t.expiresAt),
		index('account_token_user_idx').on(t.userId, t.purpose)
	]
);

export const session = sqliteTable(
	'session',
	{
		id: text().primaryKey(), // hash of the opaque token, never the token
		userId: integer()
			.notNull()
			.references(() => user.id),
		createdAt: integer().notNull(),
		expiresAt: integer().notNull(),
		lastSeenAt: integer().notNull(),
		ipHash: text(), // never written (privacy, ARCHITECTURE section 7); kept for the retention drill
		userAgent: text(),
		adminVerifiedUntil: integer(),
		adminActiveAt: integer(), // last /admin/** request; admin sessions are idle after 1 h without one
		reauthAt: integer(), // last time the password was entered again on this session (`/me`)
		sessionNetHash: text() // /24 hash with the season salt, purged after the appeal window
	},
	(t) => [index('session_user_idx').on(t.userId), index('session_expires_idx').on(t.expiresAt)]
);

/** A pending OpenID Connect sign-in (or link): single use, 10 minutes, bound to the browser. */
export const oauthState = sqliteTable(
	'oauth_state',
	{
		state: text().primaryKey(), // SHA-256 of the state sent to the provider
		provider: text().$type<IdentityProvider>().notNull(),
		purpose: text().$type<OAuthPurpose>().notNull(),
		verifier: text().notNull(), // PKCE verifier sealed under the browser cookie secret
		nonceHash: text().notNull(), // SHA-256 of the nonce the ID token must carry
		userId: integer().references(() => user.id), // the signed-in user of a `link`
		redirectTo: text().notNull().default('/'),
		createdAt: integer().notNull(),
		expiresAt: integer().notNull(),
		usedAt: integer()
	},
	(t) => [
		check('oauth_state_purpose_check', inList('purpose', OAUTH_PURPOSES)),
		index('oauth_state_expires_idx').on(t.expiresAt)
	]
);

export const season = sqliteTable(
	'season',
	{
		id: text().primaryKey(),
		name: text().notNull(),
		perfs: json<string[]>('perfs').notNull(),
		startsAt: integer().notNull(),
		endsAt: integer().notNull(),
		status: text().notNull().default('scheduled'),
		frozenAt: integer(),
		reviewEndsAt: integer(),
		config: json<Record<string, unknown>>('config').notNull(),
		rulesVersion: text().references(() => rulesVersion.version),
		registration: text().notNull().default('open'),
		// Bumped by every write that moves the standings (DQ, reinstate, exit, approve, finalise, the
		// recompute): a recompute that loaded an older revision must not store what it computed.
		standingsRev: integer().notNull().default(0),
		createdAt: integer().notNull()
	},
	() => [
		check('season_status_check', inList('status', SEASON_STATUSES)),
		check('season_registration_check', inList('registration', REGISTRATION_MODES)),
		check('season_window_check', sql`ends_at > starts_at`)
	]
);

export const seasonInvite = sqliteTable(
	'season_invite',
	{
		id: text().primaryKey(),
		seasonId: text()
			.notNull()
			.references(() => season.id),
		codeHash: text().notNull().unique(), // hash of the code, never the code
		maxUses: integer(),
		uses: integer().notNull().default(0),
		expiresAt: integer(),
		revokedAt: integer(),
		createdBy: text().notNull(),
		createdAt: integer().notNull()
	},
	(t) => [
		check(
			'season_invite_uses_check',
			sql`uses >= 0 AND (max_uses IS NULL OR uses <= max_uses)`
		),
		index('season_invite_season_idx').on(t.seasonId)
	]
);

export const seasonParticipant = sqliteTable(
	'season_participant',
	{
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		joinedAt: integer().notNull(),
		rulesVersionAccepted: text().references(() => rulesVersion.version),
		rulesAcceptedAt: integer(),
		status: text().notNull().default('pending'),
		reason: text(),
		inviteId: text().references(() => seasonInvite.id)
	},
	(t) => [
		primaryKey({ columns: [t.seasonId, t.userId] }),
		check('season_participant_status_check', inList('status', PARTICIPANT_STATUSES))
	]
);

export const tournament = sqliteTable(
	'tournament',
	{
		id: text().primaryKey(),
		lichessId: text().notNull().unique(),
		kind: text().notNull(),
		seasonId: text().references(() => season.id),
		name: text().notNull(),
		clock: text().notNull(),
		startsAt: integer().notNull(),
		minutes: integer(),
		rounds: integer(),
		status: text().notNull(),
		finishedAt: integer(),
		conditions: json<Record<string, unknown>>('conditions'),
		createdByPortal: bool('created_by_portal').notNull().default(false),
		marker: text().unique(), // `[sa:<ULID>]`, idempotency key of organizer creation
		perf: text(),
		bracketCap: integer(),
		fieldSize: integer() // frozen at the final sync
	},
	(t) => [
		check('tournament_kind_check', inList('kind', TOURNAMENT_KINDS)),
		index('tournament_season_idx').on(t.seasonId, t.startsAt)
	]
);

export const tournamentResult = sqliteTable(
	'tournament_result',
	{
		tournamentId: text()
			.notNull()
			.references(() => tournament.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		lichessRank: integer().notNull(),
		score: real().notNull().default(0),
		points: real(),
		performance: integer(),
		rating: integer(),
		fetchedAt: integer().notNull(),
		final: bool('final').notNull().default(false),
		rulesVersion: text().references(() => rulesVersion.version),
		voidReason: text(),
		gamesPlayed: integer(), // null = unknown
		tieBreak: real(),
		absent: bool('absent').notNull().default(false)
	},
	(t) => [
		primaryKey({ columns: [t.tournamentId, t.userId] }),
		index('tournament_result_user_idx').on(t.userId)
	]
);

export const tournamentGame = sqliteTable(
	'tournament_game',
	{
		id: text().primaryKey(), // Lichess game id
		tournamentId: text()
			.notNull()
			.references(() => tournament.id),
		whiteId: text().notNull(),
		blackId: text().notNull(),
		result: text().notNull(),
		clocks: json<number[]>('clocks'),
		accuracy: json<Record<string, number>>('accuracy'),
		evals: json<unknown>('evals'),
		fetchedAt: integer().notNull()
	},
	(t) => [index('tournament_game_tournament_idx').on(t.tournamentId)]
);

export const seasonStanding = sqliteTable(
	'season_standing',
	{
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		points: real().notNull(),
		breakdown: json<unknown[]>('breakdown').notNull(),
		rank: integer().notNull(),
		computedAt: integer().notNull()
	},
	(t) => [
		primaryKey({ columns: [t.seasonId, t.userId] }),
		index('season_standing_rank_idx').on(t.seasonId, t.rank)
	]
);

export const podiumWatch = sqliteTable(
	'podium_watch',
	{
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		rank: integer().notNull(),
		nextCheckAt: integer().notNull(),
		watchUntil: integer().notNull(), // final + 180 days
		lastFlagState: json<Record<string, boolean>>('last_flag_state')
	},
	(t) => [
		primaryKey({ columns: [t.seasonId, t.userId] }),
		index('podium_watch_next_idx').on(t.nextCheckAt)
	]
);

export const trophy = sqliteTable(
	'trophy',
	{
		id: text().primaryKey(),
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		rank: integer().notNull(),
		awardedAt: integer().notNull(),
		revokedAt: integer(),
		reason: text(),
		shared: bool('shared').notNull().default(false) // tied podium rank, every holder carries it
	},
	(t) => [
		check('trophy_rank_check', sql`rank BETWEEN 1 AND 3`),
		// One rank per player while a trophy is not revoked; one holder per rank unless shared.
		uniqueIndex('trophy_season_rank_active')
			.on(t.seasonId, t.rank)
			.where(sql`revoked_at IS NULL AND shared = 0`),
		uniqueIndex('trophy_season_user_active')
			.on(t.seasonId, t.userId)
			.where(sql`revoked_at IS NULL`)
	]
);

export const sponsor = sqliteTable(
	'sponsor',
	{
		id: text().primaryKey(),
		name: text().notNull(),
		tier: text().notNull(),
		blurbVi: text().notNull().default(''),
		blurbEn: text().notNull().default(''),
		mediaHash: text(), // sha256 of the re-encoded logo; the file is `<hash>.<ext>`
		mediaExt: text(),
		linkUrl: text().notNull(),
		startsAt: integer(),
		endsAt: integer(),
		// Optional sponsorship amount in the currency's smallest unit (VND has no minor unit), kept
		// private unless `showAmount` is set.
		amount: integer(),
		currency: text().notNull().default('VND'),
		showAmount: bool('show_amount').notNull().default(false),
		active: bool('active').notNull().default(true),
		sortOrder: integer().notNull().default(0),
		createdAt: integer().notNull(),
		updatedAt: integer().notNull().default(0)
	},
	() => [check('sponsor_tier_check', inList('tier', SPONSOR_TIERS))]
);

export const sponsorStat = sqliteTable(
	'sponsor_stat',
	{
		sponsorId: text()
			.notNull()
			.references(() => sponsor.id),
		day: text().notNull(), // UTC date, YYYY-MM-DD
		clicks: integer().notNull().default(0),
		impressions: integer().notNull().default(0)
	},
	(t) => [primaryKey({ columns: [t.sponsorId, t.day] })]
);

export const syncJob = sqliteTable('sync_job', {
	name: text().primaryKey(),
	cadenceMs: integer().notNull(),
	nextRunAt: integer().notNull(),
	enabled: bool('enabled').notNull().default(true)
});

export const syncRun = sqliteTable(
	'sync_run',
	{
		id: text().primaryKey(),
		jobName: text().notNull(),
		startedAt: integer().notNull(),
		finishedAt: integer(),
		status: text().notNull(),
		durationMs: integer(),
		items: integer().notNull().default(0),
		failedItems: integer().notNull().default(0),
		error: text(),
		pausedMs: integer().notNull().default(0) // 429 pauses
	},
	(t) => [
		check('sync_run_status_check', inList('status', SYNC_RUN_STATUSES)),
		index('sync_run_job_idx').on(t.jobName, t.startedAt)
	]
);

export const syncState = sqliteTable('sync_state', {
	key: text().primaryKey(), // cursors, creation-quota counter, last success per job
	value: text().notNull(),
	updatedAt: integer().notNull()
});

// ---- Arena mirror (`server/sync/jobs`: arena_feed, arena_ratings, arena_leaderboard) --------
// Archived games, ratings and leaderboards copied from arena-server's `/api/v1`. Arena owns
// every number here; the portal never edits them. User ids carry no foreign key: an erased
// account keeps its results. `game_side`, `player_rating`, `rating_dirty` and
// `leaderboard_entry` are `WITHOUT ROWID` (added by hand in migration 0012; drizzle cannot
// express it, so a future rebuild of these tables must keep it).

/** `game.rating_state`: arena's `rating.state` of the game. */
export const GAME_RATING_STATES = ['applied', 'unrated', 'failed'] as const;
export type GameRatingState = (typeof GAME_RATING_STATES)[number];
export const GAME_COLORS = ['w', 'b'] as const;
export type GameColor = (typeof GAME_COLORS)[number];

/** One archived game, as arena's feed sends it (`moves=1`); written once, never changed. */
export const game = sqliteTable(
	'game',
	{
		/** Arena game id: 8 base62 characters. */
		id: text().primaryKey(),
		/** Position in arena's feed (`seq`). */
		seq: integer().notNull().unique(),
		whiteId: integer().notNull(),
		blackId: integer().notNull(),
		/** Initial time and increment, centiseconds. */
		initCs: integer().notNull(),
		incCs: integer().notNull(),
		rated: bool('rated').notNull(),
		/** Arena perf code (`PERFS` in `server/arena/types.ts`). */
		perf: integer().notNull(),
		/** The seek or challenge the game came from (0 for none). */
		src: integer().notNull(),
		startMs: integer().notNull(),
		endMs: integer().notNull(),
		/** Arena's status name (`ARENA_STATUSES` in `server/arena/types.ts`). */
		status: text().notNull(),
		/** `1-0`, `0-1`, `1/2-1/2` or `*`. */
		result: text().notNull(),
		plies: integer().notNull(),
		ratingState: text().$type<GameRatingState>().notNull(),
		/** Each side's display rating before the game, its RD and the change; set when applied. */
		wBefore: integer(),
		wRd: integer(),
		wDelta: integer(),
		bBefore: integer(),
		bRd: integer(),
		bDelta: integer(),
		/** UCI moves separated by spaces, as arena sends them; SAN is derived at render. */
		moves: text().notNull(),
		/** Centiseconds; `clk[i]` is the mover's clock after ply `i + 1`. */
		clk: json<number[]>('clk').notNull(),
		mirroredAt: integer().notNull()
	},
	() => [
		check('game_status_check', inList('status', ARENA_STATUSES)),
		check('game_result_check', inList('result', ARENA_RESULTS)),
		check('game_rated_check', sql`rated IN (0, 1)`),
		check('game_rating_state_check', inList('rating_state', GAME_RATING_STATES)),
		check(
			'game_rating_applied_check',
			sql`(rating_state = 'applied') = (w_before IS NOT NULL AND b_before IS NOT NULL)`
		)
	]
);

/** Each player's side of a game: their game list and their rating history. */
export const gameSide = sqliteTable(
	'game_side',
	{
		userId: integer().notNull(),
		gameId: text()
			.notNull()
			.references(() => game.id),
		color: text().$type<GameColor>().notNull(),
		opponentId: integer().notNull(),
		perf: integer().notNull(),
		rated: bool('rated').notNull(),
		endMs: integer().notNull(),
		/** False for `aborted` and `noStart` games: they stay out of the player's game list. */
		listed: bool('listed').notNull(),
		/** `before + delta` when the rating was applied: one point of the rating history. */
		ratingAfter: integer()
	},
	(t) => [
		primaryKey({ columns: [t.userId, t.gameId] }),
		check('game_side_color_check', inList('color', GAME_COLORS)),
		check('game_side_rated_check', sql`rated IN (0, 1)`),
		check('game_side_listed_check', sql`listed IN (0, 1)`),
		index('game_side_list')
			.on(t.userId, t.endMs, t.gameId)
			.where(sql`listed = 1`),
		index('game_side_hist')
			.on(t.userId, t.perf, t.endMs)
			.where(sql`rating_after IS NOT NULL`)
	]
);

/** A player's current rating per perf, as arena's `/users/{u}/rating/{perf}` reports it. */
export const playerRating = sqliteTable(
	'player_rating',
	{
		userId: integer().notNull(),
		perf: integer().notNull(),
		rating: integer().notNull(),
		rd: integer().notNull(),
		provisional: bool('provisional').notNull(),
		games: integer().notNull(),
		lastMs: integer().notNull(),
		syncedAt: integer().notNull()
	},
	(t) => [primaryKey({ columns: [t.userId, t.perf] })]
);

/** Ratings to refresh: the feed `seq` of the newest applied game seen for that user and perf. */
export const ratingDirty = sqliteTable(
	'rating_dirty',
	{
		userId: integer().notNull(),
		perf: integer().notNull(),
		seq: integer().notNull()
	},
	(t) => [primaryKey({ columns: [t.userId, t.perf] })]
);

/** Arena's leaderboard per perf, replaced whole on every refresh. */
export const leaderboardEntry = sqliteTable(
	'leaderboard_entry',
	{
		perf: integer().notNull(),
		rank: integer().notNull(),
		userId: integer().notNull(),
		rating: integer().notNull(),
		rd: integer().notNull(),
		games: integer().notNull(),
		lastMs: integer().notNull()
	},
	(t) => [primaryKey({ columns: [t.perf, t.rank] })]
);

/** Feed items that failed validation or conflicted: skipped, counted, kept for the admin. */
export const feedReject = sqliteTable('feed_reject', {
	id: integer().primaryKey({ autoIncrement: true }),
	seq: integer(),
	gameId: text(),
	reason: text().notNull(),
	at: integer().notNull()
});

export const outbox = sqliteTable(
	'outbox',
	{
		id: text().primaryKey(),
		kind: text().notNull(), // pm_all, cloudflare_purge, email, announcement
		payload: json<Record<string, unknown>>('payload').notNull(),
		dedupeKey: text().notNull().unique(),
		status: text().notNull().default('pending'),
		attempts: integer().notNull().default(0),
		nextAttemptAt: integer().notNull(),
		lastError: text(),
		createdAt: integer().notNull(),
		processedAt: integer()
	},
	(t) => [
		check('outbox_status_check', inList('status', OUTBOX_STATUSES)),
		index('outbox_due_idx').on(t.status, t.nextAttemptAt)
	]
);

export const appeal = sqliteTable(
	'appeal',
	{
		id: text().primaryKey(),
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		text: text().notNull(),
		status: text().notNull().default('open'),
		deadlineAt: integer().notNull(),
		decision: text(),
		decidedBy: text(),
		decidedAt: integer(),
		reply: text(),
		createdAt: integer().notNull()
	},
	(t) => [
		check('appeal_status_check', inList('status', APPEAL_STATUSES)),
		index('appeal_season_idx').on(t.seasonId, t.status),
		// One appeal per player per season at a time (a withdrawn one frees the slot).
		uniqueIndex('appeal_one_live')
			.on(t.seasonId, t.userId)
			.where(sql`status <> 'withdrawn'`)
	]
);

export const announcement = sqliteTable('announcement', {
	id: text().primaryKey(),
	textVi: text().notNull(),
	textEn: text().notNull(),
	startsAt: integer().notNull(),
	endsAt: integer(),
	authorId: text().notNull(),
	outboxId: text().references(() => outbox.id), // linked pm-all, when sent
	createdAt: integer().notNull()
});

export const lichessSnapshot = sqliteTable(
	'lichess_snapshot',
	{
		id: text().primaryKey(),
		kind: text().notNull(), // tournament_final, finalist_games, ...
		refId: text().notNull(),
		payloadHash: text().notNull(),
		body: text().notNull(),
		fetchedAt: integer().notNull()
	},
	(t) => [uniqueIndex('lichess_snapshot_unique').on(t.kind, t.refId, t.payloadHash)]
);

// Append-only and hash chained: `hash = sha256(prev_hash || canonical row)`; triggers in
// the audit migration forbid UPDATE and DELETE.
export const auditLog = sqliteTable(
	'audit_log',
	{
		seq: integer().primaryKey({ autoIncrement: true }),
		at: integer().notNull(),
		actor: text().notNull(),
		action: text().notNull(),
		target: text(),
		payload: json<Record<string, unknown>>('payload').notNull(),
		prevHash: text().notNull(),
		hash: text().notNull().unique()
	},
	(t) => [index('audit_log_action_idx').on(t.action, t.at)]
);

export const flagReport = sqliteTable(
	'flag_report',
	{
		id: text().primaryKey(),
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		note: text().notNull(),
		status: text().notNull().default('open'),
		createdBy: text().notNull(),
		createdAt: integer().notNull()
	},
	(t) => [index('flag_report_season_idx').on(t.seasonId, t.userId)]
);

export const evidenceSnapshot = sqliteTable(
	'evidence_snapshot',
	{
		id: text().primaryKey(),
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: integer()
			.notNull()
			.references(() => user.id),
		frozenAt: integer().notNull(),
		payload: json<Record<string, unknown>>('payload').notNull(),
		purgeAfter: integer().notNull() // end of the appeal window
	},
	(t) => [index('evidence_snapshot_season_idx').on(t.seasonId, t.userId)]
);

export const seasonLive = sqliteTable('season_live', {
	seasonId: text()
		.primaryKey()
		.references(() => season.id),
	payload: json<unknown>('payload').notNull(),
	computedAt: integer().notNull()
});

// Admin second factor (TOTP). The secret is AES-GCM sealed under an env key that is never backed up.
export const adminTotp = sqliteTable('admin_totp', {
	userId: integer()
		.primaryKey()
		.references(() => user.id),
	secretEnc: text().notNull(),
	lastStep: integer().notNull().default(0), // last accepted 30 s step: blocks replay
	failedCount: integer().notNull().default(0),
	lockedUntil: integer(),
	enrolledAt: integer().notNull()
});

// One-time enrolment codes issued by the server CLI; only the hash is stored.
export const adminEnrolCode = sqliteTable(
	'admin_enrol_code',
	{
		id: text().primaryKey(),
		userId: integer()
			.notNull()
			.references(() => user.id),
		codeHash: text().notNull().unique(),
		expiresAt: integer().notNull(),
		usedAt: integer(),
		createdAt: integer().notNull()
	},
	(t) => [index('admin_enrol_code_user_idx').on(t.userId)]
);
