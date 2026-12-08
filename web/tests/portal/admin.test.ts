import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	appeal,
	flagReport,
	organizerIntent,
	session,
	syncJob,
	syncRun,
	teamMember,
	tournamentGame
} from '../../src/lib/server/db/schema.ts';
import {
	adminAudit,
	adminDashboard,
	adminFinalistReport,
	adminFlagReports,
	adminParticipants,
	adminSyncDashboard,
	adminTournaments,
	verifyAuditChain,
	verifyAuditChunk
} from '../../src/lib/server/portal/index.ts';
import { recomputeSeason } from '../../src/lib/server/standings/recompute.ts';
import { audit } from '../../src/lib/server/standings/audit.ts';
import { enqueueOutbox } from '../../src/lib/server/sync/outbox.ts';
import { lastSuccessKey } from '../../src/lib/server/sync/health.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import { addFinalSnapshot, addTournament, tempDb, type TestDb } from '../standings/world.ts';
import { DAY, NOW, SEASON_ID, T0, expectJsonSafe, liveWorld } from './helpers.ts';

let t: TestDb;
beforeEach(() => {
	t = tempDb();
});
afterEach(() => t.close());

const writeAudit = (n: number) => {
	for (let i = 1; i <= n; i++) {
		audit(t.db, {
			at: NOW + i,
			actor: 'admin',
			action: i % 2 ? 'a.odd' : 'a.even',
			target: `t${i}`,
			payload: { i }
		});
	}
};

describe('adminDashboard', () => {
	it('summarises sync, seasons, queues and the last audit rows', () => {
		liveWorld(t, 6);
		t.db.$client
			.prepare(
				"UPDATE season_participant SET status = 'pending' WHERE user_id IN ('u01','u02')"
			)
			.run();
		t.db
			.insert(appeal)
			.values({
				id: 'ap',
				seasonId: SEASON_ID,
				userId: 'u03',
				text: 'x',
				deadlineAt: NOW,
				createdAt: NOW
			})
			.run();
		t.db
			.insert(flagReport)
			.values({
				id: 'f1',
				seasonId: SEASON_ID,
				userId: 'u04',
				note: 'n',
				createdBy: 'sync',
				createdAt: NOW
			})
			.run();
		enqueueOutbox(t.db, { kind: 'x', payload: {}, dedupeKey: 'k1' }, NOW);
		t.db
			.insert(syncJob)
			.values({ name: 'tournament_live', cadenceMs: 15_000, nextRunAt: NOW })
			.run();
		setJson(t.db, lastSuccessKey('tournament_live'), NOW - 10 * 60_000, NOW);
		writeAudit(12);
		const dash = adminDashboard(t.db, NOW);
		expectJsonSafe(dash);
		expect(dash.counts).toEqual({
			pendingApprovals: 2,
			openAppeals: 1,
			openFlagReports: 1,
			pendingOutbox: 1,
			failedOutbox: 0
		});
		expect(dash.seasons.map((s) => s.id)).toEqual([SEASON_ID]);
		expect(dash.recentAudit).toHaveLength(10);
		expect(dash.recentAudit[0]!.seq).toBeGreaterThan(dash.recentAudit[9]!.seq);
		expect(dash.sync.jobs).toEqual([
			expect.objectContaining({ name: 'tournament_live', stale: true, lagMs: 10 * 60_000 })
		]);
		expect(dash.sync.staleJobs).toEqual(['tournament_live']);
		expect(dash.sync.tokenStatus).toBe('unknown');
	});

	it('shows the newest season when all are final and works on an empty database', () => {
		expect(adminDashboard(t.db, NOW).seasons).toEqual([]);
		liveWorld(t, 4, { status: 'final' });
		expect(adminDashboard(t.db, NOW).seasons.map((s) => s.status)).toEqual(['final']);
	});
});

describe('adminParticipants', () => {
	it('lists with team membership, rank, open flags and filters', () => {
		liveWorld(t, 8);
		t.db
			.insert(teamMember)
			.values({ teamId: 'team', userId: 'u01', joinedAt: T0, lastSeenAt: T0 })
			.run();
		t.db
			.insert(teamMember)
			.values({ teamId: 'team', userId: 'u02', joinedAt: T0, lastSeenAt: T0, leftAt: T0 + 1 })
			.run();
		t.db.$client
			.prepare(
				"UPDATE season_participant SET status = 'dq', reason = 'engine' WHERE user_id = 'u08'"
			)
			.run();
		recomputeSeason(t.db, SEASON_ID, NOW);
		t.db
			.insert(flagReport)
			.values({
				id: 'f1',
				seasonId: SEASON_ID,
				userId: 'u03',
				note: 'n',
				createdBy: 'sync',
				createdAt: NOW
			})
			.run();
		const all = adminParticipants(t.db, { seasonId: SEASON_ID }, NOW);
		expectJsonSafe(all);
		expect(all.paging.total).toBe(8);
		expect(all.counts).toEqual({ active: 7, dq: 1 });
		const byId = new Map(all.rows.map((r) => [r.userId, r]));
		expect(byId.get('u01')).toMatchObject({ inTeam: true, band: '1600-1999', disabled: false });
		expect(byId.get('u02')?.inTeam).toBe(false);
		expect(byId.get('u03')?.openFlagReports).toBe(1);
		expect(byId.get('u08')).toMatchObject({ status: 'dq', reason: 'engine' });
		expect(all.rows.filter((r) => r.rank !== null)).toHaveLength(7);
		expect(
			adminParticipants(t.db, { seasonId: SEASON_ID, status: 'dq' }, NOW).rows.map(
				(r) => r.userId
			)
		).toEqual(['u08']);
		expect(
			adminParticipants(t.db, { seasonId: SEASON_ID, q: 'U05' }, NOW).rows.map(
				(r) => r.userId
			)
		).toEqual(['u05']);
		const page = adminParticipants(t.db, { seasonId: SEASON_ID, page: 2, pageSize: 3 }, NOW);
		expect(page.rows.map((r) => r.userId)).toEqual(['u04', 'u05', 'u06']);
	});
});

describe('adminTournaments', () => {
	it('joins the mirror with the organizer intent and lists unfinished creations', () => {
		liveWorld(t, 5);
		addTournament(t.db, 'made', { startsAt: NOW + DAY, status: 'created' });
		const intent = (
			id: string,
			status: string,
			lichessId: string | null,
			kind = 'create_arena'
		) =>
			t.db
				.insert(organizerIntent)
				.values({
					id,
					kind: kind as 'create_arena',
					seasonId: SEASON_ID,
					dedupeKey: id,
					payload: {},
					status: status as 'sent',
					lichessId,
					lastError: status === 'failed' ? 'x'.repeat(500) : null,
					createdAt: NOW,
					updatedAt: NOW,
					createdBy: 'admin'
				})
				.run();
		intent('i-made', 'confirmed', 'made');
		intent('i-failed', 'failed', null);
		intent('i-sent', 'sent', 'not-mirrored-yet');
		intent('i-allow', 'confirmed', null, 'update_allowlist');
		const model = adminTournaments(t.db, SEASON_ID, NOW);
		expectJsonSafe(model);
		const made = model.tournaments.find((x) => x.id === 'made')!;
		expect(made.intent).toMatchObject({ id: 'i-made', status: 'confirmed' });
		expect(model.tournaments.find((x) => x.id === 't1')).toMatchObject({
			intent: null,
			resultRows: 5,
			finalRows: 5,
			createdByPortal: true
		});
		expect(model.tournaments.find((x) => x.id === 't1')?.lastFinalSyncAt).toBeGreaterThan(0);
		expect(model.openIntents.map((i) => i.id)).toEqual(['i-failed', 'i-sent']);
		expect(model.openIntents[0]!.lastError).toHaveLength(300);
	});
});

describe('audit', () => {
	it('pages newest first with a hasMore flag and filters by actor and action', () => {
		writeAudit(7);
		audit(t.db, { at: NOW, actor: 'other', action: 'x', payload: {} });
		const first = adminAudit(t.db, { pageSize: 3 }, NOW);
		expectJsonSafe(first);
		expect(first.rows.map((r) => r.seq)).toEqual([8, 7, 6]);
		expect(first.paging).toEqual({ page: 1, pageSize: 3, hasMore: true });
		expect(adminAudit(t.db, { pageSize: 3, page: 3 }, NOW).paging.hasMore).toBe(false);
		expect(adminAudit(t.db, { actor: 'other' }, NOW).rows.map((r) => r.action)).toEqual(['x']);
		expect(adminAudit(t.db, { action: 'a.odd' }, NOW).rows).toHaveLength(4);
	});

	it('verifies the chain in chunks, also an empty one, and finds the first bad row', async () => {
		expect(await verifyAuditChain(t.db)).toEqual({ ok: true, checked: 0, lastSeq: null });
		writeAudit(10);
		let yields = 0;
		const ok = await verifyAuditChain(t.db, { chunk: 3, yieldFn: async () => void yields++ });
		expect(ok).toEqual({ ok: true, checked: 10, lastSeq: 10 });
		expect(yields).toBe(3);
		expect(await verifyAuditChain(t.db)).toEqual({ ok: true, checked: 10, lastSeq: 10 });

		t.db.$client.exec('DROP TRIGGER audit_log_no_update');
		t.db.$client.prepare("UPDATE audit_log SET actor = 'mallory' WHERE seq = 7").run();
		expect(await verifyAuditChain(t.db, { chunk: 3 })).toEqual({
			ok: false,
			checked: 6,
			badSeq: 7,
			reason: 'hash'
		});
		t.db.$client.prepare("UPDATE audit_log SET actor = 'admin' WHERE seq = 7").run();
		t.db.$client
			.prepare('UPDATE audit_log SET prev_hash = ? WHERE seq = 9')
			.run('f'.repeat(64));
		expect(await verifyAuditChain(t.db)).toEqual({
			ok: false,
			checked: 8,
			badSeq: 9,
			reason: 'prev_hash'
		});
	});

	it('does one chunk of 500 rows well inside the budget', () => {
		writeAudit(600);
		const started = performance.now();
		const chunk = verifyAuditChunk(t.db);
		expect(chunk).toMatchObject({ checked: 500, bad: null, next: { afterSeq: 500 } });
		expect(performance.now() - started).toBeLessThan(100);
	});
});

describe('adminFlagReports', () => {
	it('lists reports with the account flags and the participant status', () => {
		liveWorld(t, 4);
		t.db.$client.prepare("UPDATE user SET tos_violation = 1 WHERE lichess_id = 'u01'").run();
		const report = (id: string, userId: string, status: string, at: number) =>
			t.db
				.insert(flagReport)
				.values({
					id,
					seasonId: SEASON_ID,
					userId,
					note: `note ${id}`,
					status,
					createdBy: 'sync',
					createdAt: at
				})
				.run();
		report('r1', 'u01', 'open', NOW);
		report('r2', 'u02', 'false_positive', NOW + 1);
		const model = adminFlagReports(t.db, {}, NOW);
		expectJsonSafe(model);
		expect(model.rows.map((r) => r.id)).toEqual(['r2', 'r1']);
		expect(model.rows[1]).toMatchObject({
			tosViolation: true,
			disabled: false,
			participantStatus: 'active',
			note: 'note r1'
		});
		expect(adminFlagReports(t.db, { status: 'open' }, NOW).rows.map((r) => r.id)).toEqual([
			'r1'
		]);
		expect(adminFlagReports(t.db, { seasonId: 'other' }, NOW).paging.total).toBe(0);
	});
});

describe('adminSyncDashboard', () => {
	it('adds the last runs per job and flags tournaments that do not look authoritative', () => {
		liveWorld(t, 5);
		addTournament(t.db, 'bare', { startsAt: T0 + 60 * DAY });
		addTournament(t.db, 'half', { startsAt: T0 + 61 * DAY });
		t.db.$client
			.prepare(
				"INSERT INTO tournament_result (tournament_id, user_id, lichess_rank, fetched_at, final) VALUES ('half','u01',1,0,0)"
			)
			.run();
		t.db.insert(syncJob).values({ name: 'j', cadenceMs: 1000, nextRunAt: NOW }).run();
		for (let i = 0; i < 8; i++) {
			t.db
				.insert(syncRun)
				.values({
					id: `r${i}`,
					jobName: 'j',
					startedAt: NOW + i,
					status: i === 7 ? 'failed' : 'ok',
					error: i === 7 ? 'e'.repeat(900) : null
				})
				.run();
		}
		const model = adminSyncDashboard(t.db, NOW);
		expectJsonSafe(model);
		expect(model.recentRuns.map((r) => r.id)).toEqual(['r7', 'r6', 'r5', 'r4', 'r3']);
		expect(model.recentRuns[0]!.error).toHaveLength(300);
		const issues = Object.fromEntries(
			model.reconciliation.map((r) => [r.tournamentId, r.issues])
		);
		expect(issues.t1).toEqual([]);
		expect(issues.bare).toEqual(['no_results', 'no_final_sync']);
		expect(issues.half).toEqual(['results_not_final', 'no_final_sync']);
		addFinalSnapshot(t.db, 'half', NOW);
		expect(
			adminSyncDashboard(t.db, NOW).reconciliation.find((r) => r.tournamentId === 'half')
				?.issues
		).toEqual(['results_not_final']);
	});
});

describe('adminFinalistReport', () => {
	const game = (
		id: string,
		white: string,
		black: string,
		result: string,
		clocks: number[] | null,
		tournamentId = 't1'
	) =>
		t.db
			.insert(tournamentGame)
			.values({
				id,
				tournamentId,
				whiteId: white,
				blackId: black,
				result,
				clocks,
				accuracy: { [white]: 90 },
				fetchedAt: NOW
			})
			.run();

	it('computes the top ten with pair counts, move times, accuracy and session overlaps', () => {
		liveWorld(t, 12);
		const ranked = (
			t.db.$client
				.prepare('SELECT user_id AS id FROM season_standing ORDER BY rank')
				.all() as { id: string }[]
		).map((r) => r.id);
		const [a, b, c, d, e] = ranked as [string, string, string, string, string];
		const [x, y] = ranked.slice(10) as [string, string];
		const clocks = [17900, 17900, 17800, 17750, 17600, 17500];
		for (let i = 0; i < 4; i++) {
			game(`g${i}`, i % 2 ? b : a, i % 2 ? a : b, 'white', clocks, `t${(i % 5) + 1}`);
		}
		game('short', a, c, 'white', [17900, 17900]);
		game('unknown-length', a, d, 'draw', null);
		game('void', a, e, 'void', clocks);
		game('outsider', x, y, 'white', clocks);
		const net = (userId: string, id: string, hash: string | null) =>
			t.db
				.insert(session)
				.values({
					id,
					userId,
					createdAt: NOW,
					expiresAt: NOW + 1,
					lastSeenAt: NOW,
					sessionNetHash: hash
				})
				.run();
		net(a, 's1', 'net-a');
		net(b, 's2', 'net-a');
		net(c, 's3', 'net-b');
		net(d, 's4', null);
		const report = adminFinalistReport(t.db, SEASON_ID, NOW)!;
		expectJsonSafe(report);
		expect(report.finalists.map((f) => f.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(report.gamesAnalysed).toBe(6);
		const first = report.finalists.find((f) => f.userId === a)!;
		expect(first.stats.games).toBe(6);
		expect(first.stats.repeatedOpponents).toEqual([{ opponentId: b, games: 4 }]);
		expect(first.stats.moveTimeCount).toBeGreaterThan(0);
		expect(first.stats.accuracy.games).toBeGreaterThan(0);
		expect(report.sessionOverlaps).toEqual([
			{ a: [a, b].sort()[0], b: [a, b].sort()[1], sharedHashes: ['net-a'] }
		]);
		expect(report.finalists.some((f) => f.userId === x)).toBe(false);
		expect(adminFinalistReport(t.db, 'nope', NOW)).toBeNull();
	});

	it('is empty for a season without standings', () => {
		liveWorld(t, 3);
		t.db.$client.prepare('DELETE FROM season_standing').run();
		expect(adminFinalistReport(t.db, SEASON_ID, NOW)).toMatchObject({
			finalists: [],
			gamesAnalysed: 0
		});
	});
});
