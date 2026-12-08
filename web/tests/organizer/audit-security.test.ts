import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditLog, organizerIntent } from '../../src/lib/server/db/schema.ts';
import {
	AUDIT_GENESIS,
	acceptTeamRequestsJob,
	appendAudit,
	auditHash,
	canonicalJson,
	createSeasonTournament,
	refreshAllowList,
	terminateTournament
} from '../../src/lib/server/organizer/index.ts';
import { TEAM_ID } from '../mock-lichess/fixtures.ts';
import {
	arenaSpec,
	FIXTURE_NOW,
	organizerHarness,
	SEASON_ID,
	type OrganizerHarness
} from './harness.ts';

let h: OrganizerHarness;
beforeEach(async () => {
	h = await organizerHarness();
});
afterEach(() => h.close());

describe('audit chain', () => {
	it('canonical json ignores key order and undefined', () => {
		expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }] })).toBe('{"a":[{"d":1}],"b":1}');
	});

	it('every organizer action extends a valid hash chain', async () => {
		const spec = arenaSpec({ prizeDeciding: true });
		const created = await createSeasonTournament(
			h.ctx(),
			{ seasonId: SEASON_ID, spec },
			'admin'
		);
		const lichessId = created.status === 'confirmed' ? created.lichessId! : '';
		h.db.$client
			.prepare(`UPDATE season_participant SET status = 'removed' WHERE user_id = 'bob'`)
			.run();
		await refreshAllowList(h.ctx(), lichessId, 'admin');
		await terminateTournament(h.ctx(), lichessId, 'admin');
		h.mock.data.requests.push({
			request: { teamId: TEAM_ID, userId: 'alice', date: FIXTURE_NOW },
			user: { id: 'alice', username: 'alice', createdAt: 1, seenAt: 1, perfs: {} }
		});
		await h.run(acceptTeamRequestsJob);

		const rows = h.db.select().from(auditLog).orderBy(auditLog.seq).all();
		expect(rows.length).toBeGreaterThanOrEqual(8);
		let prev = AUDIT_GENESIS;
		for (const row of rows) {
			expect(row.prevHash).toBe(prev);
			expect(row.hash).toBe(
				auditHash(prev, {
					at: row.at,
					actor: row.actor,
					action: row.action,
					target: row.target ?? undefined,
					payload: row.payload
				})
			);
			prev = row.hash;
		}
		expect(rows.every((r) => r.action.startsWith('organizer.'))).toBe(true);
	});

	it('appendAudit rolls back with the transaction that wrote it', () => {
		expect(() =>
			h.db.transaction((tx) => {
				appendAudit(tx, { at: 1, actor: 'a', action: 'organizer.test', payload: {} });
				throw new Error('rollback');
			})
		).toThrow('rollback');
		expect(h.db.select().from(auditLog).all()).toEqual([]);
	});
});

describe('secrets', () => {
	it('the organizer token never appears in intents, audit rows or recorded errors', async () => {
		await createSeasonTournament(h.ctx(), { seasonId: SEASON_ID, spec: arenaSpec() }, 'admin');
		h.mock.behaviour.serverError = { count: 1, status: 502 };
		await createSeasonTournament(
			h.ctx(),
			{ seasonId: SEASON_ID, spec: arenaSpec({ name: 'Second' }) },
			'admin'
		);
		const dump = JSON.stringify([
			h.db.select().from(organizerIntent).all(),
			h.db.select().from(auditLog).all()
		]);
		expect(dump).not.toContain('organizer-secret');
		expect(dump).not.toContain('Bearer');
	});

	it('only the Authorization header carries the token to Lichess, never a URL or a body', async () => {
		await createSeasonTournament(h.ctx(), { seasonId: SEASON_ID, spec: arenaSpec() }, 'admin');
		for (const request of h.mock.requests) {
			expect(request.authorization).toBe('Bearer organizer-secret');
			expect(JSON.stringify([request.path, request.query, request.body])).not.toContain(
				'organizer-secret'
			);
		}
	});

	it('a password is kept out of the audit log', async () => {
		await createSeasonTournament(
			h.ctx(),
			{ seasonId: SEASON_ID, spec: arenaSpec({ password: 'entry-code-42' }) },
			'admin'
		);
		expect(JSON.stringify(h.db.select().from(auditLog).all())).not.toContain('entry-code-42');
	});
});
