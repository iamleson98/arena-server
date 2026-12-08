import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import { accountLimits, leave } from '../../src/lib/features/account/actions.server.ts';
import { authLimits } from '../../src/lib/server/auth/rate-limit.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { seasonParticipant } from '../../src/lib/server/db/schema.ts';
import { ORIGIN, makeEvent, stubAuthEnv } from '../auth/harness.ts';
import {
	NOW,
	addParticipant,
	addRules,
	addSeason,
	addTournament,
	addUser,
	auditActions
} from '../participation/helpers.ts';

// The organizer context exists only while the sync engine runs: here it does.
vi.mock('../../src/lib/server/organizer/context.ts', () => ({
	organizerContext: () => ({
		ok: true,
		ctx: { db: db(), client: {}, tokens: {}, now: () => NOW }
	})
}));

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	stubAuthEnv({ DATABASE_PATH: ':memory:' });
	closeDb();
	migrateDb(db());
	addSeason(db());
	addRules(db(), 'v1');
});
afterEach(() => {
	vi.useRealTimers();
	closeDb();
	vi.unstubAllEnvs();
	for (const limiter of [...Object.values(authLimits), ...Object.values(accountLimits)]) {
		limiter.reset();
	}
});

describe('leaving the season with a running sync', () => {
	it('refreshes the allow-lists through the organizer and audits it, behind the real hook', async () => {
		addUser(db(), 'bob');
		addParticipant(db(), 'bob');
		addTournament(db(), 't1');
		const { token } = createSession(db(), {
			userId: 'bob',
			admin: false,
			userAgent: null,
			now: NOW
		});
		const made = makeEvent({
			url: `${ORIGIN}/me`,
			method: 'POST',
			form: { confirm: 'true' },
			headers: {
				origin: ORIGIN,
				'sec-fetch-site': 'same-origin',
				cookie: `__Host-session=${token}`
			}
		});
		let outcome: unknown;
		const response = await handle({
			event: made.event,
			resolve: (async () => {
				outcome = await leave(made.event as never);
				return Response.json(outcome);
			}) as Parameters<typeof handle>[0]['resolve']
		});
		expect(response.status).toBe(200);
		expect(outcome).toEqual({ ok: true, followUp: 'refreshed' });
		expect(db().select().from(seasonParticipant).get()).toMatchObject({ status: 'removed' });
		expect(auditActions(db())).toEqual(
			expect.arrayContaining(['participation.leave', 'participation.allowlist_refresh'])
		);
	});
});
