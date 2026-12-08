import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { upsertPortalTournament } from '../../src/lib/server/organizer/index.ts';
import type { ValidatedPlan } from '../../src/lib/server/organizer/index.ts';
import { organizerIntent, teamMember, tournament, user } from '../../src/lib/server/db/schema.ts';
import { teamMembersJob } from '../../src/lib/server/sync/jobs/teamMembers.ts';
import { tournamentsDiscoverJob } from '../../src/lib/server/sync/jobs/tournamentsDiscover.ts';
import { MARKER, ORGANIZER, TEAM_ID } from '../mock-lichess/fixtures.ts';
import { createHarness, seedSeason, SEASON_ID, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
	seedSeason(h.db);
});
afterEach(async () => {
	await h.close();
});

const roster = () => h.db.select().from(teamMember).orderBy(teamMember.userId).all();
const leftAt = (id: string) => roster().find((m) => m.userId === id)?.leftAt;

describe('team_members', () => {
	it('mirrors the roster into team_member, creates users and is idempotent', async () => {
		expect((await h.run(teamMembersJob)).items).toBe(5);
		const first = roster();
		expect(first.map((m) => m.userId)).toEqual(['alice', 'bob', 'carol', 'dave', 'eve']);
		expect(first.every((m) => m.teamId === TEAM_ID && m.leftAt === null)).toBe(true);
		expect(first[0]?.joinedAt).toBe(h.clock.now - 40 * 3_600_000);
		expect(h.db.select().from(user).where(eq(user.lichessId, 'eve')).get()?.username).toBe(
			'Eve'
		);
		await h.run(teamMembersJob);
		expect(roster()).toEqual(first);
	});

	it('runs at profiles priority and spaces itself by the stream duration', async () => {
		const result = await h.run(teamMembersJob);
		expect(result.nextRunAt).toBe(h.clock.now + 120_000);
	});

	it('marks a member who left and clears it when they rejoin', async () => {
		await h.run(teamMembersJob);
		const bob = h.mock.data.members.find((m) => m.id === 'bob')!;
		h.mock.data.members = h.mock.data.members.filter((m) => m.id !== 'bob');
		h.clock.now += 120_000;
		await h.run(teamMembersJob);
		expect(leftAt('bob')).toBe(h.clock.now);
		h.mock.data.members.push({ ...bob, joinedTeamAt: h.clock.now });
		await h.run(teamMembersJob);
		expect(leftAt('bob')).toBeNull();
		expect(roster().find((m) => m.userId === 'bob')?.joinedAt).toBe(h.clock.now);
	});

	it('never marks anyone as left after a truncated stream', async () => {
		await h.run(teamMembersJob);
		h.mock.data.members = h.mock.data.members.filter((m) => m.id !== 'bob');
		h.mock.behaviour.truncate = true;
		await expect(h.run(teamMembersJob)).rejects.toThrow();
		expect(leftAt('bob')).toBeNull();
	});

	it('skips the left-marking when a line was malformed', async () => {
		await h.run(teamMembersJob);
		h.mock.data.members = h.mock.data.members.filter((m) => m.id !== 'bob');
		h.mock.behaviour.malformedLine = true;
		await h.run(teamMembersJob);
		expect(leftAt('bob')).toBeNull();
	});

	it('does nothing without a team', async () => {
		h.db.run('DELETE FROM season_participant');
		h.db.run('DELETE FROM season');
		expect((await h.run(teamMembersJob)).skipped).toBe(true);
	});
});

/** The creation intents behind the fixture tournaments: only these make a tournament ours. */
function seedIntents(): void {
	const swiss = h.mock.swiss('swiss001');
	const rows = [
		{
			id: 'intent-fin',
			kind: 'create_arena' as const,
			marker: MARKER,
			lichessId: 'fin00001',
			plan: { perf: 'blitz', spec: { kind: 'arena', name: 'Weekly Blitz', maxRating: 1800 } }
		},
		{
			id: 'intent-run',
			kind: 'create_arena' as const,
			marker: '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AC]',
			lichessId: null,
			plan: { perf: 'blitz', spec: { kind: 'arena', name: 'Evening Blitz' } }
		},
		{
			id: 'intent-swiss',
			kind: 'create_swiss' as const,
			marker: null,
			lichessId: null,
			plan: {
				perf: 'rapid',
				spec: { kind: 'swiss', name: swiss.name, startsAt: swiss.startsAt }
			}
		}
	];
	for (const row of rows) {
		h.db
			.insert(organizerIntent)
			.values({
				id: row.id,
				kind: row.kind,
				seasonId: SEASON_ID,
				dedupeKey: row.id,
				payload: { plan: row.plan },
				marker: row.marker,
				status: 'confirmed',
				lichessId: row.lichessId,
				createdAt: h.clock.now,
				updatedAt: h.clock.now,
				createdBy: 'admin'
			})
			.run();
	}
}

describe('tournaments_discover', () => {
	beforeEach(seedIntents);

	it('mirrors arenas and swiss and flags portal-created tournaments', async () => {
		const result = await h.run(tournamentsDiscoverJob);
		expect(result.items).toBe(4);
		const byId = new Map(
			h.db
				.select()
				.from(tournament)
				.all()
				.map((t) => [t.lichessId, t])
		);
		expect(byId.get('fin00001')).toMatchObject({
			kind: 'arena',
			status: 'finished',
			createdByPortal: true,
			marker: MARKER,
			clock: '180+0',
			seasonId: SEASON_ID
		});
		expect(byId.get('run00001')).toMatchObject({ status: 'started', createdByPortal: true });
		expect(byId.get('man00001')).toMatchObject({
			status: 'finished',
			createdByPortal: false,
			marker: null
		});
		expect(byId.get('swiss001')).toMatchObject({
			kind: 'swiss',
			rounds: 3,
			createdByPortal: true,
			clock: '600+5'
		});
		expect(byId.get('fin00001')?.conditions).toMatchObject({
			maxRating: { perf: 'blitz', rating: 1800 }
		});
	});

	it('counts only what the organizer account created, never a forged marker', async () => {
		const forged = {
			...h.mock.arena('man00001'),
			id: 'forge001',
			createdBy: 'mallory',
			description: `${MARKER} look, I am the organizer`
		};
		h.mock.data.arenas.push(forged);
		await h.run(tournamentsDiscoverJob);
		const row = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.lichessId, 'forge001'))
			.get()!;
		expect(row).toMatchObject({ createdByPortal: false, marker: null });
		expect(
			h.db.select().from(tournament).where(eq(tournament.marker, MARKER)).all()
		).toHaveLength(1);
		expect(
			h.db.select().from(tournament).where(eq(tournament.marker, MARKER)).get()?.lichessId
		).toBe('fin00001');
	});

	it('needs a sent or confirmed creation intent: a marker we never issued does not count', async () => {
		h.mock.data.arenas.push({
			...h.mock.arena('man00001'),
			id: 'hand0001',
			createdBy: ORGANIZER,
			description: '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0ZZ] hand made by the organizer'
		});
		h.db
			.update(organizerIntent)
			.set({ status: 'planned' })
			.where(eq(organizerIntent.id, 'intent-run'))
			.run();
		await h.run(tournamentsDiscoverJob);
		const byId = new Map(
			h.db
				.select()
				.from(tournament)
				.all()
				.map((t) => [t.lichessId, t])
		);
		expect(byId.get('hand0001')).toMatchObject({ createdByPortal: false, marker: null });
		expect(
			byId.get('run00001')?.createdByPortal,
			'a planned intent never reached Lichess'
		).toBe(false);
		expect(byId.get('fin00001')?.createdByPortal).toBe(true);
	});

	it('never lets a copied marker make a second tournament ours', async () => {
		h.mock.data.arenas.push({
			...h.mock.arena('man00001'),
			id: 'copy0001',
			createdBy: ORGANIZER,
			description: `${MARKER} copied by the organizer account`
		});
		await h.run(tournamentsDiscoverJob);
		const copy = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.lichessId, 'copy0001'))
			.get()!;
		expect(copy).toMatchObject({ createdByPortal: false, marker: null });
	});

	it('takes the perf and the bracket cap of a swiss from its creation intent', async () => {
		const swiss = h.mock.swiss('swiss001');
		h.db
			.update(organizerIntent)
			.set({
				payload: {
					plan: {
						perf: 'rapid',
						spec: {
							kind: 'swiss',
							name: swiss.name,
							startsAt: swiss.startsAt,
							maxRating: 1600
						}
					}
				}
			})
			.where(eq(organizerIntent.id, 'intent-swiss'))
			.run();
		await h.run(tournamentsDiscoverJob);
		await h.run(tournamentsDiscoverJob);
		expect(
			h.db.select().from(tournament).where(eq(tournament.lichessId, 'swiss001')).get()
		).toMatchObject({ createdByPortal: true, perf: 'rapid', bracketCap: 1600 });
	});

	it('does not overwrite the cap and perf the organizer mirrored with nulls', async () => {
		const swiss = h.mock.swiss('swiss001');
		const plan = {
			perf: 'rapid',
			teamId: TEAM_ID,
			spec: { kind: 'swiss', name: swiss.name, startsAt: swiss.startsAt, maxRating: 1600 }
		} as unknown as ValidatedPlan;
		h.db
			.update(organizerIntent)
			.set({ payload: { plan } })
			.where(eq(organizerIntent.id, 'intent-swiss'))
			.run();
		upsertPortalTournament(h.db, {
			lichessId: 'swiss001',
			marker: '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AD]',
			seasonId: SEASON_ID,
			plan: {
				...plan,
				spec: {
					...plan.spec,
					rounds: 3,
					roundIntervalSeconds: 10,
					clock: { limitSeconds: 600, incrementSeconds: 5 }
				}
			} as unknown as ValidatedPlan
		});
		await h.run(tournamentsDiscoverJob);
		expect(
			h.db.select().from(tournament).where(eq(tournament.lichessId, 'swiss001')).get()
		).toMatchObject({ createdByPortal: true, perf: 'rapid', bracketCap: 1600 });
	});

	it('asks for the organizer tournaments with their own filtered calls', async () => {
		await h.run(tournamentsDiscoverJob);
		const lists = h.mock.requests.filter((r) => /\/(arena|swiss)$/.test(r.path));
		expect(lists.map((r) => [r.path.split('/').pop(), r.query.createdBy ?? null])).toEqual([
			['arena', null],
			['swiss', null],
			['arena', ORGANIZER],
			['swiss', ORGANIZER]
		]);
	});

	it('keeps our tournaments even when foreign ones fill the general list window', async () => {
		h.mock.data.arenas = [
			...Array.from({ length: 100 }, (_, i) => ({
				...h.mock.arena('man00001'),
				id: `foe${String(i).padStart(5, '0')}`,
				createdBy: 'mallory'
			})),
			...h.mock.data.arenas
		];
		await h.run(tournamentsDiscoverJob);
		const ours = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.createdByPortal, true))
			.all();
		expect(ours.map((t) => t.lichessId).sort()).toEqual(['fin00001', 'run00001', 'swiss001']);
	});

	it('sets no portal flag without a usable organizer token and upgrades later', async () => {
		const valid = h.tokens;
		h.tokens.current = () => Promise.resolve({ status: 'absent' });
		await h.run(tournamentsDiscoverJob);
		expect(
			h.db.select().from(tournament).where(eq(tournament.createdByPortal, true)).all()
		).toHaveLength(0);
		expect(h.mock.requests.some((r) => r.query.createdBy)).toBe(false);
		h.tokens.current = valid.current;
		h.tokens.current = () =>
			Promise.resolve({
				status: 'valid',
				credential: { token: 'organizer-secret', lichessId: ORGANIZER, scopes: [] }
			});
		await h.run(tournamentsDiscoverJob);
		expect(
			h.db.select().from(tournament).where(eq(tournament.createdByPortal, true)).all()
		).toHaveLength(3);
	});

	it('does not set the flag when the token is undecryptable', async () => {
		h.tokens.current = () => Promise.resolve({ status: 'undecryptable', lichessId: ORGANIZER });
		await h.run(tournamentsDiscoverJob);
		expect(
			h.db.select().from(tournament).where(eq(tournament.createdByPortal, true)).all()
		).toHaveLength(0);
	});

	it('is idempotent and fetches details only for new organizer arenas', async () => {
		await h.run(tournamentsDiscoverJob);
		const rows = h.db.select().from(tournament).orderBy(tournament.lichessId).all();
		const detailCalls = () =>
			h.mock.requests.filter((r) => /^\/api\/tournament\/[^/]+$/.test(r.path)).length;
		expect(detailCalls()).toBe(2);
		await h.run(tournamentsDiscoverJob);
		expect(h.db.select().from(tournament).orderBy(tournament.lichessId).all()).toEqual(rows);
		expect(detailCalls()).toBe(2);
	});

	it('never moves a status backwards and keeps the first finish time', async () => {
		await h.run(tournamentsDiscoverJob);
		const before = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.lichessId, 'fin00001'))
			.get()!;
		h.mock.arena('fin00001').status = 20;
		h.clock.now += 60_000;
		await h.run(tournamentsDiscoverJob);
		const after = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.lichessId, 'fin00001'))
			.get()!;
		expect(after.status).toBe('finished');
		expect(after.finishedAt).toBe(before.finishedAt);
	});

	it('survives an unavailable details endpoint and retries the tournament next run', async () => {
		h.mock.data.swisses = [];
		h.mock.data.arenas = [{ ...h.mock.arena('fin00001'), id: 'late0001' }];
		h.mock.behaviour.serverError = { count: 99, status: 503 };
		await expect(h.run(tournamentsDiscoverJob)).rejects.toThrow();
		expect(h.db.select().from(tournament).all()).toHaveLength(0);
		h.mock.behaviour.serverError = undefined;
		expect((await h.run(tournamentsDiscoverJob)).items).toBe(1);
	});
});
