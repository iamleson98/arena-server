import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { auditLog, organizerIntent, season } from '../db/schema.ts';
import { AUDIT_GENESIS, auditHash } from '../organizer/index.ts';
import {
	finalistStats,
	pointsDenominator,
	type FinalistGame,
	type SessionNetHash
} from '../season/index.ts';
import { getSeasonOverview, listSeasons } from '../seasons/service.ts';
import { seasonConfig } from '../standings/loader.ts';
import { getSyncHealth, type SyncHealth } from '../sync/health.ts';
import { yieldToLoop } from '../sync/mirror.ts';
import { pageOf, pagingOf } from './common.ts';
import type {
	AdminAuditModel,
	AdminDashboardModel,
	AdminFinalistReportModel,
	AdminFlagReportsModel,
	AdminParticipantRow,
	AdminParticipantsModel,
	AdminSyncDashboardModel,
	AdminSyncSummary,
	AdminTournamentsModel,
	AuditRowView,
	AuditVerdict,
	FinalistRow
} from './types.ts';

const ERROR_MAX = 300;
const trim = (text: string | null): string | null =>
	text === null ? null : text.slice(0, ERROR_MAX);
const count = (db: Db, query: string, ...params: unknown[]): number =>
	(db.$client.prepare(query).get(...params) as { n: number }).n;

// ---- sync ----

function syncSummary(health: SyncHealth): AdminSyncSummary {
	return {
		available: health.available,
		state: health.sync.state,
		message: health.sync.message,
		lanePausedUntil: health.lanePausedUntil,
		tokenStatus: health.organizerToken,
		jobs: health.jobs.map((j) => ({
			name: j.name,
			enabled: j.enabled,
			cadenceMs: j.cadenceMs,
			lastSuccessAt: j.lastSuccessAt,
			lagMs: j.lagMs,
			stale: j.stale,
			lastRunStatus: j.lastRunStatus,
			lastError: trim(j.lastError?.message ?? null)
		})),
		staleJobs: health.jobs.filter((j) => j.enabled && j.stale).map((j) => j.name),
		blockedTournaments: health.blockedFinalizations.map((b) => ({
			tournamentId: b.tournamentId,
			reason: b.reason,
			at: b.at
		})),
		finalizeFailures: health.failingFinalizations.map((f) => ({
			tournamentId: f.tournamentId,
			attempts: f.attempts,
			lastError: trim(f.lastError)
		})),
		gamesBacklog: health.gamesBacklog,
		oldestUnfinalizedAgeMs: health.oldestUnfinalizedAgeMs
	};
}

const auditRow = (r: typeof auditLog.$inferSelect): AuditRowView => ({
	seq: r.seq,
	at: r.at,
	actor: r.actor,
	action: r.action,
	target: r.target,
	payload: r.payload
});

/** The admin landing page: sync summary, season overviews, queues and the last audit rows. */
export function adminDashboard(db: Db, now: number = Date.now()): AdminDashboardModel {
	const all = listSeasons(db);
	const open = all.filter((s) => s.status !== 'final');
	const shown = open.length > 0 ? open : all.slice(0, 1);
	const outbox = new Map(
		(
			db.$client
				.prepare('SELECT status, count(*) AS n FROM outbox GROUP BY status')
				.all() as {
				status: string;
				n: number;
			}[]
		).map((r) => [r.status, r.n])
	);
	return {
		serverNow: now,
		sync: syncSummary(getSyncHealth({ db, now })),
		seasons: shown.flatMap((s) => getSeasonOverview(db, s.id, now) ?? []),
		counts: {
			pendingApprovals: count(
				db,
				`SELECT count(*) AS n FROM season_participant sp JOIN season s ON s.id = sp.season_id
				 WHERE sp.status = 'pending' AND s.status != 'final'`
			),
			openAppeals: count(db, "SELECT count(*) AS n FROM appeal WHERE status = 'open'"),
			openFlagReports: count(
				db,
				"SELECT count(*) AS n FROM flag_report WHERE status = 'open'"
			),
			pendingOutbox: outbox.get('pending') ?? 0,
			failedOutbox: outbox.get('failed') ?? 0
		},
		recentAudit: db
			.select()
			.from(auditLog)
			.orderBy(desc(auditLog.seq))
			.limit(10)
			.all()
			.map(auditRow)
	};
}

/** Per-job health, the last runs of every job and a check that finished tournaments look authoritative. */
export function adminSyncDashboard(db: Db, now: number = Date.now()): AdminSyncDashboardModel {
	const health = getSyncHealth({ db, now });
	const runs = db.$client.prepare(
		`SELECT id, job_name AS jobName, status, started_at AS startedAt, duration_ms AS durationMs,
		        items, failed_items AS failedItems, paused_ms AS pausedMs, error
		 FROM sync_run WHERE job_name = ? ORDER BY started_at DESC LIMIT 5`
	);
	const recentRuns = health.jobs.flatMap((j) =>
		(
			runs.all(j.name) as Omit<AdminSyncDashboardModel['recentRuns'][number], 'error'> &
				{ error: string | null }[]
		).map((r) => ({ ...r, error: trim(r.error) }))
	) as AdminSyncDashboardModel['recentRuns'];
	const rows = db.$client
		.prepare(
			`SELECT t.id, t.name,
			   (SELECT count(*) FROM tournament_result r WHERE r.tournament_id = t.id) AS resultRows,
			   (SELECT count(*) FROM tournament_result r WHERE r.tournament_id = t.id AND r.final = 1) AS finalRows,
			   (SELECT max(fetched_at) FROM lichess_snapshot s WHERE s.kind = 'tournament_final' AND s.ref_id = t.id) AS lastFinalSyncAt
			 FROM tournament t JOIN season se ON se.id = t.season_id
			 WHERE t.status = 'finished' AND se.status != 'final'
			 ORDER BY t.starts_at, t.id`
		)
		.all() as {
		id: string;
		name: string;
		resultRows: number;
		finalRows: number;
		lastFinalSyncAt: number | null;
	}[];
	return {
		serverNow: now,
		health,
		recentRuns,
		reconciliation: rows.map((r) => ({
			tournamentId: r.id,
			name: r.name,
			resultRows: r.resultRows,
			finalRows: r.finalRows,
			lastFinalSyncAt: r.lastFinalSyncAt,
			issues: [
				...(r.resultRows === 0 ? (['no_results'] as const) : []),
				...(r.resultRows > 0 && r.finalRows < r.resultRows
					? (['results_not_final'] as const)
					: []),
				...(r.lastFinalSyncAt === null ? (['no_final_sync'] as const) : [])
			]
		}))
	};
}

// ---- participants, tournaments, flags ----

export interface AdminParticipantsQuery {
	seasonId: string;
	status?: string;
	/** Part of a username or Lichess id. */
	q?: string;
	page?: number;
	pageSize?: number;
}

export function adminParticipants(
	db: Db,
	query: AdminParticipantsQuery,
	now: number = Date.now()
): AdminParticipantsModel {
	const window = pageOf(query.page, query.pageSize, 50);
	const q = (query.q ?? '').trim().toLowerCase().slice(0, 40);
	const params = { season: query.seasonId, status: query.status ?? null, q };
	const where = `sp.season_id = @season AND (@status IS NULL OR sp.status = @status)
		AND (@q = '' OR instr(lower(u.username), @q) > 0 OR instr(u.lichess_id, @q) > 0)`;
	const joins = `FROM season_participant sp
		JOIN user u ON u.lichess_id = sp.user_id
		JOIN season s ON s.id = sp.season_id`;
	const rows = db.$client
		.prepare(
			`SELECT sp.user_id AS userId, u.username, u.title, sp.status, sp.reason, sp.band,
			   sp.rating_at_join AS ratingAtJoin, sp.rating_peak90 AS ratingPeak90, sp.joined_at AS joinedAt,
			   sp.rules_version_accepted AS rulesVersionAccepted, sp.rules_accepted_at AS rulesAcceptedAt,
			   u.disabled, u.tos_violation AS tosViolation, u.last_profile_sync_at AS profileSyncedAt,
			   EXISTS (SELECT 1 FROM team_member tm WHERE tm.team_id = s.team_id AND tm.user_id = sp.user_id
			           AND tm.left_at IS NULL) AS inTeam,
			   (SELECT rank FROM season_standing st WHERE st.season_id = sp.season_id AND st.user_id = sp.user_id) AS rank,
			   (SELECT points FROM season_standing st WHERE st.season_id = sp.season_id AND st.user_id = sp.user_id) AS points,
			   (SELECT count(*) FROM flag_report f WHERE f.season_id = sp.season_id AND f.user_id = sp.user_id
			           AND f.status = 'open') AS openFlagReports
			 ${joins} WHERE ${where}
			 ORDER BY sp.joined_at, sp.user_id LIMIT @limit OFFSET @offset`
		)
		.all({ ...params, limit: window.pageSize, offset: window.offset }) as (Omit<
		AdminParticipantRow,
		'disabled' | 'tosViolation' | 'inTeam'
	> & { disabled: number; tosViolation: number; inTeam: number })[];
	const total = count(db, `SELECT count(*) AS n ${joins} WHERE ${where}`, params);
	const counts = Object.fromEntries(
		(
			db.$client
				.prepare(
					'SELECT status, count(*) AS n FROM season_participant WHERE season_id = ? GROUP BY status'
				)
				.all(query.seasonId) as { status: string; n: number }[]
		).map((r) => [r.status, r.n])
	);
	return {
		serverNow: now,
		seasonId: query.seasonId,
		rows: rows.map((r) => ({
			...r,
			disabled: r.disabled === 1,
			tosViolation: r.tosViolation === 1,
			inTeam: r.inTeam === 1
		})),
		paging: pagingOf(window, total),
		counts
	};
}

/** Mirror rows of a season's tournaments with the organizer intent behind each, plus unfinished creations. */
export function adminTournaments(
	db: Db,
	seasonId: string,
	now: number = Date.now()
): AdminTournamentsModel {
	const rows = db.$client
		.prepare(
			`SELECT t.*,
			   (SELECT count(*) FROM tournament_result r WHERE r.tournament_id = t.id) AS resultRows,
			   (SELECT count(*) FROM tournament_result r WHERE r.tournament_id = t.id AND r.final = 1) AS finalRows,
			   (SELECT max(fetched_at) FROM lichess_snapshot s WHERE s.kind = 'tournament_final' AND s.ref_id = t.id) AS lastFinalSyncAt
			 FROM tournament t WHERE t.season_id = ? ORDER BY t.starts_at, t.id`
		)
		.all(seasonId) as (Record<string, unknown> & {
		id: string;
		lichess_id: string;
		kind: string;
		name: string;
		clock: string;
		perf: string | null;
		status: string;
		starts_at: number;
		finished_at: number | null;
		created_by_portal: number;
		bracket_cap: number | null;
		field_size: number | null;
		resultRows: number;
		finalRows: number;
		lastFinalSyncAt: number | null;
	})[];
	const intents = rows.length
		? db
				.select()
				.from(organizerIntent)
				.where(
					inArray(
						organizerIntent.lichessId,
						rows.map((r) => r.lichess_id)
					)
				)
				.orderBy(asc(organizerIntent.updatedAt))
				.all()
		: [];
	const latest = new Map(intents.map((i) => [i.lichessId, i]));
	const mirrored = new Set(rows.map((r) => r.lichess_id));
	const open = db
		.select()
		.from(organizerIntent)
		.where(
			and(
				eq(organizerIntent.seasonId, seasonId),
				inArray(organizerIntent.status, ['planned', 'sent', 'failed']),
				inArray(organizerIntent.kind, ['create_arena', 'create_swiss'])
			)
		)
		.orderBy(asc(organizerIntent.createdAt))
		.all()
		.filter((i) => i.lichessId === null || !mirrored.has(i.lichessId));
	return {
		serverNow: now,
		seasonId,
		tournaments: rows.map((r) => {
			const intent = latest.get(r.lichess_id);
			return {
				id: r.id,
				lichessId: r.lichess_id,
				name: r.name,
				kind: r.kind as 'arena' | 'swiss',
				clock: r.clock,
				perf: r.perf,
				status: r.status,
				startsAt: r.starts_at,
				finishedAt: r.finished_at,
				createdByPortal: r.created_by_portal === 1,
				bracketCap: r.bracket_cap,
				fieldSize: r.field_size,
				resultRows: r.resultRows,
				finalRows: r.finalRows,
				lastFinalSyncAt: r.lastFinalSyncAt,
				intent: intent
					? {
							id: intent.id,
							kind: intent.kind,
							status: intent.status,
							attempts: intent.attempts,
							lastError: trim(intent.lastError),
							updatedAt: intent.updatedAt
						}
					: null
			};
		}),
		openIntents: open.map((i) => ({
			id: i.id,
			kind: i.kind,
			status: i.status,
			attempts: i.attempts,
			lastError: trim(i.lastError),
			createdAt: i.createdAt,
			updatedAt: i.updatedAt
		}))
	};
}

export interface AdminFlagReportsQuery {
	status?: string;
	seasonId?: string;
	page?: number;
	pageSize?: number;
}

export function adminFlagReports(
	db: Db,
	query: AdminFlagReportsQuery = {},
	now: number = Date.now()
): AdminFlagReportsModel {
	const window = pageOf(query.page, query.pageSize, 50);
	const params = { status: query.status ?? null, season: query.seasonId ?? null };
	const where =
		'(@status IS NULL OR f.status = @status) AND (@season IS NULL OR f.season_id = @season)';
	const rows = db.$client
		.prepare(
			`SELECT f.id, f.season_id AS seasonId, f.user_id AS userId, u.username, u.title, f.note, f.status,
			   f.created_by AS createdBy, f.created_at AS createdAt, u.disabled, u.tos_violation AS tosViolation,
			   (SELECT sp.status FROM season_participant sp WHERE sp.season_id = f.season_id AND sp.user_id = f.user_id) AS participantStatus
			 FROM flag_report f JOIN user u ON u.lichess_id = f.user_id
			 WHERE ${where} ORDER BY f.created_at DESC, f.id LIMIT @limit OFFSET @offset`
		)
		.all({ ...params, limit: window.pageSize, offset: window.offset }) as (Omit<
		AdminFlagReportsModel['rows'][number],
		'disabled' | 'tosViolation'
	> & { disabled: number; tosViolation: number })[];
	const total = count(db, `SELECT count(*) AS n FROM flag_report f WHERE ${where}`, params);
	return {
		serverNow: now,
		rows: rows.map((r) => ({
			...r,
			disabled: r.disabled === 1,
			tosViolation: r.tosViolation === 1
		})),
		paging: pagingOf(window, total)
	};
}

// ---- audit ----

export interface AdminAuditQuery {
	page?: number;
	pageSize?: number;
	actor?: string;
	action?: string;
}

/** Newest first. `hasMore` instead of a total: counting a filtered log would scan it. */
export function adminAudit(
	db: Db,
	query: AdminAuditQuery = {},
	now: number = Date.now()
): AdminAuditModel {
	const window = pageOf(query.page, query.pageSize, 50);
	const rows = db
		.select()
		.from(auditLog)
		.where(
			and(
				query.actor === undefined ? undefined : eq(auditLog.actor, query.actor),
				query.action === undefined ? undefined : eq(auditLog.action, query.action)
			)
		)
		.orderBy(desc(auditLog.seq))
		.limit(window.pageSize + 1)
		.offset(window.offset)
		.all();
	return {
		serverNow: now,
		rows: rows.slice(0, window.pageSize).map(auditRow),
		paging: {
			page: window.page,
			pageSize: window.pageSize,
			hasMore: rows.length > window.pageSize
		}
	};
}

/** Rows verified per synchronous step: about 5 ms, far below the 20 ms budget. */
export const AUDIT_VERIFY_CHUNK = 500;

export interface AuditChunk {
	checked: number;
	/** `seq` of the last row verified; null for an empty chunk. */
	lastSeq: number | null;
	/** Where the next chunk starts; null when the log is exhausted. */
	next: { afterSeq: number; prevHash: string } | null;
	bad: { seq: number; reason: 'prev_hash' | 'hash' } | null;
}

/** One bounded step of the chain walk: `limit` rows after `afterSeq`, linked from `prevHash`. */
export function verifyAuditChunk(
	db: Db,
	from: { afterSeq: number; prevHash: string } = { afterSeq: 0, prevHash: AUDIT_GENESIS },
	limit: number = AUDIT_VERIFY_CHUNK
): AuditChunk {
	const rows = db.$client
		.prepare(
			`SELECT seq, at, actor, action, target, payload, prev_hash AS prevHash, hash
			 FROM audit_log WHERE seq > ? ORDER BY seq LIMIT ?`
		)
		.all(from.afterSeq, limit) as {
		seq: number;
		at: number;
		actor: string;
		action: string;
		target: string | null;
		payload: string;
		prevHash: string;
		hash: string;
	}[];
	let previous = from.prevHash;
	for (const [index, r] of rows.entries()) {
		if (r.prevHash !== previous)
			return {
				checked: index,
				lastSeq: null,
				next: null,
				bad: { seq: r.seq, reason: 'prev_hash' }
			};
		const expected = auditHash(previous, {
			at: r.at,
			actor: r.actor,
			action: r.action,
			target: r.target ?? undefined,
			payload: JSON.parse(r.payload) as Record<string, unknown>
		});
		if (r.hash !== expected)
			return {
				checked: index,
				lastSeq: null,
				next: null,
				bad: { seq: r.seq, reason: 'hash' }
			};
		previous = r.hash;
	}
	const last = rows.at(-1);
	return {
		checked: rows.length,
		lastSeq: last?.seq ?? null,
		next: last && rows.length === limit ? { afterSeq: last.seq, prevHash: previous } : null,
		bad: null
	};
}

/**
 * Walks the whole hash chain from the genesis hash in chunks, yielding to the event loop between
 * them: `ok`, or the first bad `seq`. `checked` is the number of rows verified before the end or
 * the first failure.
 */
export async function verifyAuditChain(
	db: Db,
	options: { chunk?: number; yieldFn?: () => Promise<void> } = {}
): Promise<AuditVerdict> {
	const yieldFn = options.yieldFn ?? yieldToLoop;
	let from: { afterSeq: number; prevHash: string } | null = {
		afterSeq: 0,
		prevHash: AUDIT_GENESIS
	};
	let checked = 0;
	let lastSeq: number | null = null;
	while (from) {
		const step = verifyAuditChunk(db, from, options.chunk ?? AUDIT_VERIFY_CHUNK);
		if (step.bad) {
			return {
				ok: false,
				checked: checked + step.checked,
				badSeq: step.bad.seq,
				reason: step.bad.reason
			};
		}
		checked += step.checked;
		lastSeq = step.lastSeq ?? lastSeq;
		from = step.next;
		if (from) await yieldFn();
	}
	return { ok: true, checked, lastSeq };
}

// ---- finalist report ----

const UNKNOWN_MOVES = 10_000;
const CS_TO_MS = 10;

/** Per-move times (ms) from Lichess clocks (centiseconds remaining after each ply, white first). */
function moveTimes(clocks: readonly number[], clock: string): FinalistGame['moveTimesMs'] {
	const [limit, increment] = clock.split('+').map(Number);
	if (!Number.isFinite(limit) || !Number.isFinite(increment)) return null;
	const white: number[] = [];
	const black: number[] = [];
	clocks.forEach((remaining, ply) => {
		const before = ply < 2 ? limit! * 100 : clocks[ply - 2]!;
		const spent = Math.max(0, (before - remaining + increment! * 100) * CS_TO_MS);
		(ply % 2 === 0 ? white : black).push(spent);
	});
	return { white, black };
}

/**
 * The owner's finalist report: the top 10 of the official standings and `finalistStats` over the
 * stored games (clocks, accuracy) of season tournaments, plus overlaps of portal-session network
 * hashes. Read only; the caller gates it behind step-up.
 */
export function adminFinalistReport(
	db: Db,
	seasonId: string,
	now: number = Date.now()
): AdminFinalistReportModel | null {
	const row = db.select().from(season).where(eq(season.id, seasonId)).get();
	if (!row) return null;
	const den = pointsDenominator(seasonConfig(row));
	const top = db.$client
		.prepare(
			`SELECT st.user_id AS userId, st.rank, st.points, u.username, u.title,
			   u.created_at_lichess AS accountCreatedAt, u.disabled, u.tos_violation AS tosViolation,
			   u.last_profile_sync_at AS profileSyncedAt
			 FROM season_standing st JOIN user u ON u.lichess_id = st.user_id
			 WHERE st.season_id = ? ORDER BY st.rank, st.user_id LIMIT 10`
		)
		.all(seasonId) as {
		userId: string;
		rank: number;
		points: number;
		username: string;
		title: string | null;
		accountCreatedAt: number | null;
		disabled: number;
		tosViolation: number;
		profileSyncedAt: number | null;
	}[];
	const ids = top.map((t) => t.userId);
	const marks = ids.map(() => '?').join(',');
	const raw =
		ids.length === 0
			? []
			: (db.$client
					.prepare(
						`SELECT g.id, g.tournament_id AS tournamentId, g.white_id AS whiteId, g.black_id AS blackId,
						   g.result, g.clocks, g.accuracy, t.clock
						 FROM tournament_game g JOIN tournament t ON t.id = g.tournament_id
						 WHERE t.season_id = ? AND t.created_by_portal = 1 AND g.result IN ('white','black','draw')
						   AND (g.white_id IN (${marks}) OR g.black_id IN (${marks}))`
					)
					.all(seasonId, ...ids, ...ids) as {
					id: string;
					tournamentId: string;
					whiteId: string;
					blackId: string;
					result: 'white' | 'black' | 'draw';
					clocks: string | null;
					accuracy: string | null;
					clock: string;
				}[]);
	const games: FinalistGame[] = raw.map((g) => {
		const clocks = g.clocks === null ? null : (JSON.parse(g.clocks) as number[]);
		const accuracy =
			g.accuracy === null ? null : (JSON.parse(g.accuracy) as Record<string, number>);
		const times = clocks ? moveTimes(clocks, g.clock) : null;
		return {
			id: g.id,
			tournamentId: g.tournamentId,
			whiteId: g.whiteId,
			blackId: g.blackId,
			result: g.result,
			moves: clocks ? Math.ceil(clocks.length / 2) : UNKNOWN_MOVES,
			durationMs: times ? [...times.white, ...times.black].reduce((a, b) => a + b, 0) : null,
			moveTimesMs: times,
			accuracy: accuracy ? { white: accuracy[g.whiteId], black: accuracy[g.blackId] } : null
		};
	});
	const sessionNets: SessionNetHash[] =
		ids.length === 0
			? []
			: (db.$client
					.prepare(
						`SELECT DISTINCT user_id AS userId, session_net_hash AS hash FROM session
						 WHERE user_id IN (${marks}) AND session_net_hash IS NOT NULL`
					)
					.all(...ids) as SessionNetHash[]);
	const report = finalistStats({ finalists: ids, games, sessionNets });
	const stats = new Map(report.finalists.map((f) => [f.userId, f]));
	const finalists: FinalistRow[] = top.flatMap((t) => {
		const s = stats.get(t.userId);
		return s
			? [
					{
						userId: t.userId,
						username: t.username,
						title: t.title,
						rank: t.rank,
						pointsNum: Math.round(t.points * den),
						points: t.points,
						accountCreatedAt: t.accountCreatedAt,
						disabled: t.disabled === 1,
						tosViolation: t.tosViolation === 1,
						profileSyncedAt: t.profileSyncedAt,
						stats: s
					}
				]
			: [];
	});
	return {
		serverNow: now,
		seasonId,
		frozenAt: row.frozenAt,
		pointsDen: den,
		finalists,
		commonOpponents: [...report.commonOpponents],
		sessionOverlaps: [...report.sessionOverlaps],
		skippedGameIds: [...report.skippedGameIds],
		gamesAnalysed: games.length - report.skippedGameIds.length
	};
}
