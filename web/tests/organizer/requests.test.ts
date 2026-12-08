import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LichessError } from '../../src/lib/server/lichess/errors.ts';
import { auditLog, season, seasonParticipant, user } from '../../src/lib/server/db/schema.ts';
import { acceptTeamRequestsJob, decideRequest } from '../../src/lib/server/organizer/index.ts';
import { ensureUsers } from '../../src/lib/server/sync/mirror.ts';
import { FIXTURE_NOW, TEAM_ID, type MockProfile } from '../mock-lichess/fixtures.ts';
import {
	intents,
	organizerHarness,
	SEASON_ID,
	withClient,
	type OrganizerHarness
} from './harness.ts';

let h: OrganizerHarness;
beforeEach(async () => {
	h = await organizerHarness();
	h.mock.data.requests = [];
});
afterEach(() => h.close());

const profile = (id: string, extra: Partial<MockProfile> = {}): MockProfile => ({
	id,
	username: id,
	createdAt: FIXTURE_NOW - 400 * 86_400_000,
	seenAt: FIXTURE_NOW,
	perfs: {},
	...extra
});
const request = (id: string, date = FIXTURE_NOW - 1000, extra: Partial<MockProfile> = {}) =>
	h.mock.data.requests.push({
		request: { teamId: TEAM_ID, userId: id, date },
		user: profile(id, extra)
	});
const participant = (id: string, status: string) => {
	ensureUsers(h.db, [{ id, username: id }], FIXTURE_NOW);
	h.db
		.insert(seasonParticipant)
		.values({ seasonId: SEASON_ID, userId: id, joinedAt: FIXTURE_NOW, status })
		.run();
};
const decisions = () =>
	h.mock.requests
		.filter((r) => r.method === 'POST' && r.path.includes('/request/'))
		.map((r) => `${r.path.split('/').at(-1)}:${r.path.split('/').at(-2)}`)
		.sort();

describe('decideRequest', () => {
	it.each([
		[{ flagged: false, participantStatuses: ['active'] }, 'accept'],
		[{ flagged: true, participantStatuses: ['active'] }, 'decline'],
		[{ flagged: false, participantStatuses: ['pending'] }, 'hold'],
		[{ flagged: false, participantStatuses: ['removed'] }, 'decline'],
		[{ flagged: false, participantStatuses: ['dq'] }, 'decline'],
		[{ flagged: false, participantStatuses: [] }, 'decline'],
		[{ flagged: false, participantStatuses: ['removed', 'active'] }, 'accept']
	] as const)('%j -> %s', (input, expected) => {
		expect(decideRequest(input)).toBe(expected);
	});
});

describe('acceptTeamRequestsJob', () => {
	it('is the 2 minute team_requests job', () => {
		expect(acceptTeamRequestsJob).toMatchObject({ name: 'team_requests', cadenceMs: 120_000 });
	});

	it('accepts active participants and declines everyone else (acceptance matrix)', async () => {
		participant('erin', 'pending');
		participant('frank', 'removed');
		participant('gina', 'dq');
		participant('harry', 'active'); // flagged on Lichess in the request payload
		participant('ivy', 'active'); // flagged in our mirror
		h.db.update(user).set({ disabled: true }).where(eq(user.lichessId, 'ivy')).run();
		for (const id of ['alice', 'erin', 'frank', 'gina', 'harry', 'ivy', 'zed']) {
			request(id, FIXTURE_NOW - 1000, id === 'harry' ? { tosViolation: true } : {});
		}
		const result = await h.run(acceptTeamRequestsJob);
		expect(result).toMatchObject({ items: 6, failedItems: 0 });
		expect(decisions()).toEqual([
			'accept:alice',
			'decline:frank',
			'decline:gina',
			'decline:harry',
			'decline:ivy',
			'decline:zed'
		]);
		// The pending participant is left waiting on Lichess, untouched.
		expect(h.mock.data.requests.map((r) => r.request.userId)).toEqual(['erin']);
		expect(
			intents(h)
				.map((i) => `${i.kind}:${i.dedupeKey.split(':')[1]}`)
				.sort()
		).toEqual([
			'accept_request:alice',
			'decline_request:frank',
			'decline_request:gina',
			'decline_request:harry',
			'decline_request:ivy',
			'decline_request:zed'
		]);
		expect(intents(h).every((i) => i.status === 'confirmed')).toBe(true);
		const calls = h.mock.requests.filter((r) => r.path.includes('/request/'));
		expect(calls.every((c) => c.authorization === 'Bearer organizer-secret')).toBe(true);
	});

	it('writes an audit row per planned and confirmed action', async () => {
		request('alice');
		request('zed');
		await h.run(acceptTeamRequestsJob);
		const actions = h.db.select().from(auditLog).orderBy(auditLog.seq).all();
		expect(actions.map((a) => a.action)).toEqual([
			'organizer.accept_request.planned',
			'organizer.accept_request.confirmed',
			'organizer.decline_request.planned',
			'organizer.decline_request.confirmed'
		]);
		expect(actions[0]).toMatchObject({ actor: 'system:team_requests', target: 'alice' });
	});

	it('is idempotent: a request still listed after a confirmed intent is not answered twice', async () => {
		request('alice', 5000);
		await h.run(acceptTeamRequestsJob);
		expect(decisions()).toEqual(['accept:alice']);
		request('alice', 5000); // Lichess list lagging behind: same request instance
		await h.run(acceptTeamRequestsJob);
		expect(decisions()).toEqual(['accept:alice']);
		expect(intents(h)).toHaveLength(1);
	});

	it('a re-request later is a new request and is answered again', async () => {
		request('alice', 5000);
		await h.run(acceptTeamRequestsJob);
		request('alice', 9000);
		await h.run(acceptTeamRequestsJob);
		expect(decisions()).toEqual(['accept:alice', 'accept:alice']);
	});

	it('a failed answer is retried on the next run (idempotent endpoint), within the attempt bound', async () => {
		request('alice');
		let calls = 0;
		const flaky = withClient(h.client, {
			acceptRequest: async (...args) => {
				if (++calls === 1) throw new LichessError('network', 'reset');
				return h.client.acceptRequest(
					...(args as Parameters<typeof h.client.acceptRequest>)
				);
			}
		});
		const run = () => acceptTeamRequestsJob.run({ ...h.context(), client: flaky });
		expect(await run()).toMatchObject({ items: 0, failedItems: 0 });
		expect(intents(h)[0]).toMatchObject({ status: 'planned', attempts: 1 });
		h.clock.now += 120_000;
		expect(await run()).toMatchObject({ items: 1 });
		expect(intents(h)[0]).toMatchObject({ status: 'confirmed', attempts: 2 });
	});

	it('a participant who became active after being held is accepted on a later run', async () => {
		participant('erin', 'pending');
		request('erin');
		await h.run(acceptTeamRequestsJob);
		expect(decisions()).toEqual([]);
		h.db
			.update(seasonParticipant)
			.set({ status: 'active' })
			.where(eq(seasonParticipant.userId, 'erin'))
			.run();
		await h.run(acceptTeamRequestsJob);
		expect(decisions()).toEqual(['accept:erin']);
	});

	it('skips without a usable organizer token and stops on a paused lane', async () => {
		request('alice');
		const tokens = { current: () => Promise.resolve({ status: 'absent' as const }) };
		expect(await acceptTeamRequestsJob.run({ ...h.context(), tokens })).toMatchObject({
			skipped: true
		});
		expect(h.mock.requests).toEqual([]);

		request('zed');
		const limited = withClient(h.client, {
			teamRequests: async (...args) => {
				const list = await h.client.teamRequests(
					...(args as Parameters<typeof h.client.teamRequests>)
				);
				h.mock.behaviour.rateLimit = { count: 1 };
				return list;
			}
		});
		const result = await acceptTeamRequestsJob.run({ ...h.context(), client: limited });
		expect(result).toMatchObject({ items: 0, partial: true });
		expect(intents(h)).toHaveLength(1); // the loop stopped at the first paused answer
		expect(intents(h)[0]).toMatchObject({ status: 'planned', attempts: 0 });
	});

	it('does not poll the team of a final season', async () => {
		request('alice');
		h.db.update(season).set({ status: 'final' }).run();
		expect(await h.run(acceptTeamRequestsJob)).toMatchObject({ skipped: true });
		expect(h.mock.requests).toEqual([]);
	});
});
