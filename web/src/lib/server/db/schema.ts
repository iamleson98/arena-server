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

// Conventions: snake_case names (drizzle `casing`), text ids (ULID, or the Lichess id when it
// is the natural key), times are UTC milliseconds in integer `*_at` columns, booleans are
// 0/1 integers, JSON is text. Derived numbers (`season_standing`) are recomputable at any time.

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
export const INTENT_KINDS = [
	'create_arena',
	'create_swiss',
	'update_allowlist',
	'terminate',
	'accept_request',
	'decline_request',
	'kick_member'
] as const;
export const INTENT_STATUSES = ['planned', 'sent', 'confirmed', 'failed', 'abandoned'] as const;
export type IntentKind = (typeof INTENT_KINDS)[number];
export type IntentStatus = (typeof INTENT_STATUSES)[number];
export const SYNC_RUN_STATUSES = ['running', 'ok', 'failed', 'paused'] as const;

export const user = sqliteTable('user', {
	lichessId: text().primaryKey(),
	username: text().notNull(),
	title: text(),
	createdAtLichess: integer(),
	disabled: bool('disabled').notNull().default(false),
	tosViolation: bool('tos_violation').notNull().default(false),
	lastProfileSyncAt: integer(),
	ratings: json<Record<string, unknown>>('ratings'),
	ratingsSyncedAt: integer(),
	// Not read by auth: the env allow-list (ADMIN_LICHESS_IDS) is the only source of roles (F1).
	roles: json<string[]>('roles')
		.notNull()
		.default(sql`'[]'`),
	createdAt: integer().notNull()
});

export const session = sqliteTable(
	'session',
	{
		id: text().primaryKey(), // hash of the opaque token, never the token
		userId: text()
			.notNull()
			.references(() => user.lichessId),
		createdAt: integer().notNull(),
		expiresAt: integer().notNull(),
		lastSeenAt: integer().notNull(),
		ipHash: text(), // never written (privacy, ARCHITECTURE section 7); kept for the retention drill
		userAgent: text(),
		adminVerifiedUntil: integer(),
		adminActiveAt: integer(), // last /admin/** request; admin sessions are idle after 1 h without one
		sessionNetHash: text() // /24 hash with the season salt, purged after the appeal window
	},
	(t) => [index('session_user_idx').on(t.userId), index('session_expires_idx').on(t.expiresAt)]
);

export const oauthState = sqliteTable(
	'oauth_state',
	{
		state: text().primaryKey(), // SHA-256 of the state sent to Lichess
		verifier: text().notNull(), // PKCE verifier sealed under the browser cookie secret
		redirectTo: text().notNull().default('/'),
		createdAt: integer().notNull(),
		expiresAt: integer().notNull(),
		usedAt: integer()
	},
	(t) => [index('oauth_state_expires_idx').on(t.expiresAt)]
);

export const organizerToken = sqliteTable('organizer_token', {
	id: text().primaryKey(),
	lichessId: text().notNull(),
	ciphertext: text().notNull(), // AES-GCM, key from env, never in backups
	iv: text().notNull(),
	scopes: json<string[]>('scopes').notNull(),
	expiresAt: integer(),
	createdAt: integer().notNull(),
	revokedAt: integer()
});

export const rulesVersion = sqliteTable('rules_version', {
	version: text().primaryKey(),
	textVi: text().notNull(),
	textEn: text().notNull(),
	changelog: text().notNull().default(''),
	effectiveAt: integer().notNull(),
	material: bool('material').notNull().default(false)
});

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
		teamId: text().notNull(),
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
		userId: text()
			.notNull()
			.references(() => user.lichessId),
		joinedAt: integer().notNull(),
		rulesVersionAccepted: text().references(() => rulesVersion.version),
		rulesAcceptedAt: integer(),
		status: text().notNull().default('pending'),
		reason: text(),
		inviteId: text().references(() => seasonInvite.id),
		// Rating band, fixed at joining from the strongest Lichess rating in the season's perf over
		// the previous 90 days, so nobody can drop a rating to enter a weaker band.
		band: text(),
		ratingAtJoin: integer(),
		ratingPeak90: integer()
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
		userId: text()
			.notNull()
			.references(() => user.lichessId),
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
		userId: text()
			.notNull()
			.references(() => user.lichessId),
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

export const ratingHistorySnapshot = sqliteTable(
	'rating_history_snapshot',
	{
		id: text().primaryKey(),
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: text()
			.notNull()
			.references(() => user.lichessId),
		perf: text().notNull(),
		peakRating: integer().notNull(),
		sourceHash: text().notNull(),
		fetchedAt: integer().notNull()
	},
	(t) => [uniqueIndex('rating_history_snapshot_unique').on(t.seasonId, t.userId, t.perf)]
);

export const podiumWatch = sqliteTable(
	'podium_watch',
	{
		seasonId: text()
			.notNull()
			.references(() => season.id),
		userId: text()
			.notNull()
			.references(() => user.lichessId),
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
		userId: text()
			.notNull()
			.references(() => user.lichessId),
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
		userId: text()
			.notNull()
			.references(() => user.lichessId),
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
		userId: text()
			.notNull()
			.references(() => user.lichessId),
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
		userId: text()
			.notNull()
			.references(() => user.lichessId),
		frozenAt: integer().notNull(),
		payload: json<Record<string, unknown>>('payload').notNull(),
		purgeAfter: integer().notNull() // end of the appeal window
	},
	(t) => [index('evidence_snapshot_season_idx').on(t.seasonId, t.userId)]
);

export const teamMember = sqliteTable(
	'team_member',
	{
		teamId: text().notNull(),
		userId: text()
			.notNull()
			.references(() => user.lichessId),
		joinedAt: integer().notNull(),
		leftAt: integer(),
		lastSeenAt: integer().notNull()
	},
	(t) => [
		primaryKey({ columns: [t.teamId, t.userId] }),
		index('team_member_active_idx')
			.on(t.teamId, t.userId)
			.where(sql`left_at IS NULL`),
		index('team_member_user_idx').on(t.userId)
	]
);

export const seasonLive = sqliteTable('season_live', {
	seasonId: text()
		.primaryKey()
		.references(() => season.id),
	payload: json<unknown>('payload').notNull(),
	computedAt: integer().notNull()
});

// Written BEFORE the Lichess call of every organizer action (create, update, terminate, accept,
// decline, kick); the outcome is recorded after. `marker` (`[sa:<ULID>]`, the id for creates) is
// what the discover job and the reconcile step match a tournament against.
export const organizerIntent = sqliteTable(
	'organizer_intent',
	{
		id: text().primaryKey(), // ULID
		kind: text().$type<IntentKind>().notNull(),
		seasonId: text().references(() => season.id),
		dedupeKey: text().notNull(),
		payload: json<Record<string, unknown>>('payload').notNull(),
		marker: text().unique(),
		status: text().$type<IntentStatus>().notNull().default('planned'),
		lichessId: text(),
		attempts: integer().notNull().default(0),
		lastError: text(),
		createdAt: integer().notNull(),
		updatedAt: integer().notNull(),
		createdBy: text().notNull()
	},
	(t) => [
		check('organizer_intent_kind_check', inList('kind', INTENT_KINDS)),
		check('organizer_intent_status_check', inList('status', INTENT_STATUSES)),
		uniqueIndex('organizer_intent_dedupe').on(t.kind, t.dedupeKey),
		index('organizer_intent_status_idx').on(t.status, t.updatedAt),
		index('organizer_intent_lichess_idx').on(t.lichessId)
	]
);

// Admin second factor (TOTP). The secret is AES-GCM sealed under an env key that is never backed up.
export const adminTotp = sqliteTable('admin_totp', {
	userId: text()
		.primaryKey()
		.references(() => user.lichessId),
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
		userId: text().notNull(),
		codeHash: text().notNull().unique(),
		expiresAt: integer().notNull(),
		usedAt: integer(),
		createdAt: integer().notNull()
	},
	(t) => [index('admin_enrol_code_user_idx').on(t.userId)]
);
