import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LichessError } from '../../src/lib/server/lichess/errors.ts';
import {
	auditLog,
	organizerIntent,
	seasonParticipant,
	tournament
} from '../../src/lib/server/db/schema.ts';
import {
	createSeasonTournament,
	refreshAllowList,
	removeFromTeam,
	terminateTournament,
	type TournamentSpec
} from '../../src/lib/server/organizer/index.ts';
import { ensureUsers } from '../../src/lib/server/sync/mirror.ts';
import { TEAM_ID } from '../mock-lichess/fixtures.ts';
import {
	arenaSpec,
	DAY,
	FIXTURE_NOW,
	intents,
	organizerHarness,
	SEASON_ID,
	swissSpec,
	withClient,
	writes,
	type OrganizerHarness
} from './harness.ts';

let h: OrganizerHarness;
beforeEach(async () => {
	h = await organizerHarness();
});
afterEach(() => h.close());

const createPrize = async (
	spec: TournamentSpec = arenaSpec({ prizeDeciding: true, name: 'Season Final' })
) => {
	const r = await createSeasonTournament(h.ctx(), { seasonId: SEASON_ID, spec }, 'admin');
	if (r.status !== 'confirmed' || !r.lichessId) throw new Error('create failed');
	return r.lichessId;
};
const setStatus = (userId: string, status: string) =>
	h.db
		.update(seasonParticipant)
		.set({ status })
		.where(eq(seasonParticipant.userId, userId))
		.run();
const addActive = (id: string) => {
	ensureUsers(h.db, [{ id, username: id }], FIXTURE_NOW);
	h.db
		.insert(seasonParticipant)
		.values({ seasonId: SEASON_ID, userId: id, joinedAt: FIXTURE_NOW, status: 'active' })
		.run();
};

describe('refreshAllowList', () => {
	it('re-sends the full form (clock fields included) with the regenerated list', async () => {
		const id = await createPrize();
		addActive('erin');
		setStatus('bob', 'removed');
		const out = await refreshAllowList(h.ctx(), id, 'admin');
		expect(out.status).toBe('confirmed');

		const update = writes(h.mock).at(-1)!;
		expect(update.path).toBe(`/api/tournament/${id}`);
		const form = new URLSearchParams(update.body);
		expect(form.get('conditions.allowList')).toBe('alice,carol,dave,erin');
		for (const required of ['clockTime', 'clockIncrement', 'minutes', 'startDate', 'name']) {
			expect(form.has(required), required).toBe(true);
		}
		expect(form.get('description')).toContain('[sa:');
		expect(h.mock.arena(id).conditions?.['conditions.allowList']).toBe('alice,carol,dave,erin');
		const actions = h.db
			.select()
			.from(auditLog)
			.orderBy(auditLog.seq)
			.all()
			.map((r) => r.action);
		expect(actions).toContain('organizer.update_allowlist.confirmed');
	});

	it('is a no-op when nothing changed and idempotent on a repeat', async () => {
		const id = await createPrize();
		expect(await refreshAllowList(h.ctx(), id, 'admin')).toEqual({ status: 'unchanged' });
		addActive('erin');
		await refreshAllowList(h.ctx(), id, 'admin');
		expect(await refreshAllowList(h.ctx(), id, 'admin')).toEqual({ status: 'unchanged' });
		expect(writes(h.mock).filter((w) => w.path === `/api/tournament/${id}`)).toHaveLength(1);
	});

	it('can go back to an earlier list (A, B, A)', async () => {
		const id = await createPrize();
		addActive('erin');
		await refreshAllowList(h.ctx(), id, 'admin');
		setStatus('erin', 'removed');
		const back = await refreshAllowList(h.ctx(), id, 'admin');
		expect(back.status).toBe('confirmed');
		expect(h.mock.arena(id).conditions?.['conditions.allowList']).toBe('alice,bob,carol,dave');
		expect(intents(h, 'update_allowlist')).toHaveLength(2);
	});

	it('uses the swiss edit endpoint for a swiss', async () => {
		const id = await createPrize(swissSpec({ prizeDeciding: true }));
		addActive('erin');
		const out = await refreshAllowList(h.ctx(), id, 'admin');
		expect(out.status).toBe('confirmed');
		const update = writes(h.mock).at(-1)!;
		expect(update.path).toBe(`/api/swiss/${id}/edit`);
		const form = new URLSearchParams(update.body);
		expect(form.get('nbRounds')).toBe('7');
		expect(form.get('clock.limit')).toBe('180');
	});

	it('refuses once the tournament has started or was not made with a list', async () => {
		const id = await createPrize();
		addActive('erin');
		h.clock.now = FIXTURE_NOW + 2 * DAY + 1000;
		expect(await refreshAllowList(h.ctx(), id, 'admin')).toEqual({
			status: 'refused',
			reason: 'tournament_started'
		});
		h.clock.now = FIXTURE_NOW;
		h.db
			.update(tournament)
			.set({ status: 'started' })
			.where(eq(tournament.lichessId, id))
			.run();
		expect(await refreshAllowList(h.ctx(), id, 'admin')).toMatchObject({
			reason: 'tournament_started'
		});
		h.db
			.update(tournament)
			.set({ status: 'created' })
			.where(eq(tournament.lichessId, id))
			.run();

		const open = await createSeasonTournament(
			h.ctx(),
			{ seasonId: SEASON_ID, spec: arenaSpec({ name: 'Open' }) },
			'admin'
		);
		expect(
			await refreshAllowList(
				h.ctx(),
				open.status === 'confirmed' ? open.lichessId! : '',
				'admin'
			)
		).toEqual({ status: 'refused', reason: 'no_allow_list' });
		expect(await refreshAllowList(h.ctx(), 'unknown', 'admin')).toEqual({
			status: 'refused',
			reason: 'unknown_tournament'
		});
	});

	it('refuses a tournament the portal did not create, an empty list and a list over the limit', async () => {
		const id = await createPrize();
		addActive('erin');
		expect(await refreshAllowList(h.ctx({ allowListMax: 4 }), id, 'admin')).toEqual({
			status: 'refused',
			reason: 'allow_list_too_long'
		});
		h.db.update(seasonParticipant).set({ status: 'removed' }).run();
		expect(await refreshAllowList(h.ctx(), id, 'admin')).toEqual({
			status: 'refused',
			reason: 'allow_list_empty'
		});
		const manual = h.mock.data.arenas[0]!;
		h.db
			.insert(tournament)
			.values({
				id: 'm1',
				lichessId: manual.id,
				kind: 'arena',
				name: 'x',
				clock: '1+0',
				startsAt: FIXTURE_NOW + DAY,
				status: 'created'
			})
			.run();
		expect(await refreshAllowList(h.ctx(), manual.id, 'admin')).toEqual({
			status: 'refused',
			reason: 'not_portal_tournament'
		});
	});

	it('an update whose response was lost is simply re-sent (the update is idempotent)', async () => {
		const id = await createPrize();
		addActive('erin');
		h.mock.behaviour.loseResponse = { count: 1 };
		const lost = await refreshAllowList(h.ctx(), id, 'admin');
		expect(lost).toMatchObject({ status: 'pending', reason: 'unknown_outcome' });
		h.clock.now += 120_000;
		const row = intents(h, 'update_allowlist')[0]!;
		const retry = await refreshAllowList(h.ctx(), id, 'admin');
		expect(retry).toMatchObject({ status: 'confirmed', intentId: row.id });
	});
});

describe('terminateTournament', () => {
	it('terminates a portal tournament, mirrors it as terminated and audits', async () => {
		const id = await createPrize(arenaSpec({ name: 'Doomed' }));
		const out = await terminateTournament(h.ctx(), id, 'admin');
		expect(out.status).toBe('confirmed');
		expect(writes(h.mock).at(-1)!.path).toBe(`/api/tournament/${id}/terminate`);
		expect(h.mock.arena(id).status).toBe(30);
		expect(
			h.db.select().from(tournament).where(eq(tournament.lichessId, id)).get()!.status
		).toBe('terminated');
		expect(
			h.db
				.select()
				.from(auditLog)
				.all()
				.some((r) => r.action === 'organizer.terminate.confirmed')
		).toBe(true);
		// Repeating is refused locally (already terminated), nothing more is sent.
		expect(await terminateTournament(h.ctx(), id, 'admin')).toEqual({
			status: 'refused',
			reason: 'already_finished'
		});
	});

	it('terminates a swiss and refuses an unknown or foreign tournament', async () => {
		const id = await createPrize(swissSpec());
		expect((await terminateTournament(h.ctx(), id, 'admin')).status).toBe('confirmed');
		expect(writes(h.mock).at(-1)!.path).toBe(`/api/swiss/${id}/terminate`);
		expect(await terminateTournament(h.ctx(), 'nope', 'admin')).toMatchObject({
			reason: 'unknown_tournament'
		});
	});

	it('a 4xx answer is recorded as failed', async () => {
		const id = await createPrize();
		const refusing = withClient(h.client, {
			terminateTournament: () => {
				throw new LichessError('http', 'Lichess answered 400', { status: 400 });
			}
		});
		const out = await terminateTournament(h.ctx({ client: refusing }), id, 'admin');
		expect(out).toMatchObject({ status: 'failed' });
		expect(
			h.db.select().from(organizerIntent).where(eq(organizerIntent.kind, 'terminate')).get()!
				.status
		).toBe('failed');
	});
});

describe('removeFromTeam', () => {
	const kicks = () => h.mock.requests.filter((r) => r.path.includes('/kick/'));

	it('kicks a removed participant once, through the organizer token', async () => {
		setStatus('bob', 'removed');
		const out = await removeFromTeam(h.ctx(), { teamId: TEAM_ID, userId: 'Bob' }, 'admin');
		expect(out.status).toBe('confirmed');
		expect(kicks()).toHaveLength(1);
		expect(kicks()[0]).toMatchObject({
			path: `/api/team/${TEAM_ID}/kick/bob`,
			authorization: 'Bearer organizer-secret'
		});
		expect(
			await removeFromTeam(h.ctx(), { teamId: TEAM_ID, userId: 'bob' }, 'admin')
		).toMatchObject({
			status: 'confirmed'
		});
		expect(kicks()).toHaveLength(1);
	});

	it('kicks again after the person joined again and was removed again', async () => {
		setStatus('bob', 'dq');
		await removeFromTeam(h.ctx(), { teamId: TEAM_ID, userId: 'bob' }, 'admin');
		h.db
			.insert(organizerIntent)
			.values({
				id: 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ',
				kind: 'accept_request',
				dedupeKey: `${TEAM_ID}:bob:5`,
				payload: {},
				status: 'confirmed',
				createdAt: FIXTURE_NOW,
				updatedAt: FIXTURE_NOW,
				createdBy: 'system'
			})
			.run();
		await removeFromTeam(h.ctx(), { teamId: TEAM_ID, userId: 'bob' }, 'admin');
		expect(kicks()).toHaveLength(2);
	});

	it('refuses anyone who is active or pending, or not a participant removed', async () => {
		expect(
			await removeFromTeam(h.ctx(), { teamId: TEAM_ID, userId: 'alice' }, 'admin')
		).toEqual({
			status: 'refused',
			reason: 'still_active'
		});
		expect(await removeFromTeam(h.ctx(), { teamId: TEAM_ID, userId: 'zed' }, 'admin')).toEqual({
			status: 'refused',
			reason: 'not_removed'
		});
		expect(kicks()).toHaveLength(0);
	});
});
