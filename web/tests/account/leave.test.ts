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
	addUser,
	auditActions
} from '../participation/helpers.ts';

const BOB = 2;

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

describe('leaving the season', () => {
	it('removes the player and audits it, behind the real hook', async () => {
		addUser(db(), BOB);
		addParticipant(db(), BOB);
		const { token } = createSession(db(), {
			userId: BOB,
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
		expect(outcome).toEqual({ ok: true });
		expect(db().select().from(seasonParticipant).get()).toMatchObject({ status: 'removed' });
		expect(auditActions(db())).toEqual(['participation.leave']);
	});
});
