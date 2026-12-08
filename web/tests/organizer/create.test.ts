import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LichessError } from '../../src/lib/server/lichess/errors.ts';
import {
	auditLog,
	season,
	seasonParticipant,
	tournament,
	user
} from '../../src/lib/server/db/schema.ts';
import {
	MAX_ATTEMPTS,
	RETRY_BACKOFF_MS,
	SENT_STALE_MS,
	createSeasonTournament,
	findIntentByMarker,
	findSwissIntent,
	resumeOrganizerIntentsJob,
	type TournamentSpec
} from '../../src/lib/server/organizer/index.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import { ORGANIZER } from '../mock-lichess/fixtures.ts';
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

const plan = (spec: TournamentSpec = arenaSpec(), idempotencyKey?: string) => ({
	seasonId: SEASON_ID,
	spec,
	idempotencyKey
});
const auditActions = () =>
	h.db
		.select({ action: auditLog.action })
		.from(auditLog)
		.orderBy(auditLog.seq)
		.all()
		.map((r) => r.action);
const timeout = () => {
	throw new LichessError('timeout', 'request timed out');
};

describe('createSeasonTournament', () => {
	it('creates an arena: intent confirmed, mirror row portal-created, audit written', async () => {
		const spec = arenaSpec({ maxRating: 1800, description: 'Weekly blitz' });
		const result = await createSeasonTournament(h.ctx(), plan(spec), 'admin-1');
		expect(result.status).toBe('confirmed');
		if (result.status !== 'confirmed') return;

		const [intent] = intents(h, 'create_arena');
		expect(intent).toMatchObject({
			status: 'confirmed',
			attempts: 1,
			lichessId: result.lichessId,
			createdBy: 'admin-1',
			seasonId: SEASON_ID
		});
		expect(intent!.marker).toBe(`[sa:${intent!.id}]`);
		expect(findIntentByMarker(h.db, intent!.marker!)?.id).toBe(intent!.id);

		const [sent] = writes(h.mock);
		expect(sent!.path).toBe('/api/tournament');
		expect(sent!.authorization).toBe('Bearer organizer-secret');
		const form = new URLSearchParams(sent!.body);
		expect(form.get('description')).toBe(`Weekly blitz\n\n${intent!.marker}`);
		expect(form.get('streakable')).toBe('false');
		expect(form.get('berserkable')).toBe('false');
		expect(form.get('conditions.teamMember.teamId')).toBe('arena-team');

		const mirror = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.lichessId, result.lichessId!))
			.get();
		expect(mirror).toMatchObject({
			createdByPortal: true,
			marker: intent!.marker,
			kind: 'arena',
			perf: 'blitz',
			bracketCap: 1800,
			status: 'created',
			seasonId: SEASON_ID,
			clock: '300+0',
			minutes: 60
		});
		expect(auditActions()).toEqual([
			'organizer.create_arena.planned',
			'organizer.create_arena.confirmed'
		]);
	});

	it('creates a swiss through the team endpoint and finds it by name and start', async () => {
		const spec = swissSpec();
		const result = await createSeasonTournament(h.ctx(), plan(spec), 'admin-1');
		expect(result.status).toBe('confirmed');
		expect(writes(h.mock)[0]!.path).toBe('/api/swiss/new/arena-team');
		expect(findSwissIntent(h.db, { name: spec.name, startsAt: spec.startsAt })?.kind).toBe(
			'create_swiss'
		);
		expect(findSwissIntent(h.db, { name: 'other', startsAt: spec.startsAt })).toBeUndefined();
		const mirror = h.db.select().from(tournament).where(eq(tournament.kind, 'swiss')).get();
		expect(mirror).toMatchObject({ createdByPortal: true, rounds: 7, clock: '180+2' });
	});

	it('refuses an invalid plan before writing anything or calling Lichess', async () => {
		const result = await createSeasonTournament(
			h.ctx(),
			plan(arenaSpec({ minutes: 65 })),
			'admin-1'
		);
		expect(result).toEqual({ status: 'refused', errors: ['invalid_duration'] });
		expect(intents(h)).toEqual([]);
		expect(h.mock.requests).toEqual([]);
		expect(auditActions()).toEqual([]);
	});

	it('refuses an unknown season and a missing organizer token', async () => {
		const unknown = await createSeasonTournament(
			h.ctx(),
			{ seasonId: 'nope', spec: arenaSpec() },
			'a'
		);
		expect(unknown).toEqual({ status: 'refused', errors: ['unknown_season'] });
		const tokens = { current: () => Promise.resolve({ status: 'absent' as const }) };
		const noToken = await createSeasonTournament(h.ctx({ tokens }), plan(), 'a');
		expect(noToken).toEqual({ status: 'refused', errors: ['no_organizer_token'] });
		expect(h.mock.requests).toEqual([]);
	});

	it('enforces the weekly cap across creations (pending plans count too)', async () => {
		const start = arenaSpec().startsAt;
		for (let i = 0; i < 3; i++) {
			const r = await createSeasonTournament(
				h.ctx(),
				plan(arenaSpec({ name: `Arena ${i}`, startsAt: start + i * 3_600_000 })),
				'a'
			);
			expect(r.status).toBe('confirmed');
		}
		const fourth = await createSeasonTournament(
			h.ctx(),
			plan(arenaSpec({ name: 'Arena 4', startsAt: start + 4 * 3_600_000 })),
			'a'
		);
		expect(fourth).toEqual({ status: 'refused', errors: ['weekly_cap_reached'] });
		expect(writes(h.mock)).toHaveLength(3);
	});

	describe('daily quota', () => {
		it('refuses before calling Lichess once 12 public creations are counted', async () => {
			setJson(h.db, `organizer_quota:public:2026-11-17`, 12, FIXTURE_NOW);
			const r = await createSeasonTournament(h.ctx(), plan(), 'a');
			expect(r).toEqual({ status: 'refused', errors: ['quota_exhausted'] });
			expect(h.mock.requests).toEqual([]);
			expect(intents(h)).toEqual([]);
		});

		it('counts each send per Lichess day and resets the next day', async () => {
			const weekly = h.db.select().from(season).get()!;
			h.db
				.update(season)
				.set({ config: { weeklyCap: 50 } })
				.where(eq(season.id, weekly.id))
				.run();
			for (let i = 0; i < 12; i++) {
				const spec = arenaSpec({
					name: `Arena ${i}`,
					startsAt: FIXTURE_NOW + 2 * DAY + i * 60_000
				});
				expect((await createSeasonTournament(h.ctx(), plan(spec), 'a')).status).toBe(
					'confirmed'
				);
			}
			const extra = arenaSpec({
				name: 'Arena 13',
				startsAt: FIXTURE_NOW + 2 * DAY + 13 * 60_000
			});
			expect(await createSeasonTournament(h.ctx(), plan(extra), 'a')).toEqual({
				status: 'refused',
				errors: ['quota_exhausted']
			});
			expect(writes(h.mock)).toHaveLength(12);
			h.clock.now += DAY;
			h.mock.created = { public: 0, private: 0 }; // Lichess's own counter resets too
			expect((await createSeasonTournament(h.ctx(), plan(extra), 'a')).status).toBe(
				'confirmed'
			);
		});

		it('a 429 from Lichess pauses without consuming an attempt or a quota slot', async () => {
			h.mock.behaviour.rateLimit = { count: 1 };
			const r = await createSeasonTournament(h.ctx(), plan(), 'a');
			expect(r).toMatchObject({ status: 'pending', reason: 'paused' });
			const [row] = intents(h);
			expect(row).toMatchObject({ status: 'planned', attempts: 0 });
			expect(
				h.db.$client
					.prepare(`SELECT value FROM sync_state WHERE key LIKE 'organizer_quota%'`)
					.get()
			).toEqual({
				value: '0'
			});
		});
	});

	describe('idempotency', () => {
		it('a double submit sends once and returns the same tournament', async () => {
			const first = await createSeasonTournament(h.ctx(), plan(), 'a');
			const second = await createSeasonTournament(h.ctx(), plan(), 'a');
			expect(second).toEqual(first);
			expect(writes(h.mock)).toHaveLength(1);
			expect(intents(h)).toHaveLength(1);
		});

		it('two concurrent submits send once', async () => {
			const [one, two] = await Promise.all([
				createSeasonTournament(h.ctx(), plan(), 'a'),
				createSeasonTournament(h.ctx(), plan(), 'a')
			]);
			expect(writes(h.mock)).toHaveLength(1);
			expect(
				[one.status, two.status].filter((s) => s === 'confirmed').length
			).toBeGreaterThanOrEqual(1);
		});

		it('a confirmed intent is never re-sent, even when the plan would no longer validate', async () => {
			await createSeasonTournament(h.ctx(), plan(), 'a');
			h.clock.now = FIXTURE_NOW + 3 * DAY; // the start is now in the past
			const again = await createSeasonTournament(h.ctx(), plan(), 'a');
			expect(again.status).toBe('confirmed');
			expect(writes(h.mock)).toHaveLength(1);
		});

		it('an explicit idempotency key identifies the submission', async () => {
			await createSeasonTournament(h.ctx(), plan(arenaSpec(), 'form-1'), 'a');
			await createSeasonTournament(
				h.ctx(),
				plan(arenaSpec({ name: 'Renamed' }), 'form-1'),
				'a'
			);
			expect(writes(h.mock)).toHaveLength(1);
		});

		it('crash after the call but before recording: the next run reconciles by marker', async () => {
			// The call reaches Lichess, then the process "dies" and the reconcile listing fails too.
			const crashing = withClient(h.client, {
				createArena: async (...args) => {
					await h.client.createArena(
						...(args as Parameters<typeof h.client.createArena>)
					);
					throw new Error('process died');
				},
				teamArenas: () => Promise.reject(new LichessError('network', 'down'))
			});
			const first = await createSeasonTournament(h.ctx({ client: crashing }), plan(), 'a');
			expect(first).toMatchObject({ status: 'pending', reason: 'unknown_outcome' });
			expect(intents(h)[0]).toMatchObject({ status: 'sent', attempts: 1 });
			expect(h.mock.data.arenas.filter((a) => a.id.startsWith('mk'))).toHaveLength(1);

			// Too early: still in flight.
			expect(await h.run(resumeOrganizerIntentsJob)).toMatchObject({ items: 0 });
			expect(intents(h)[0]!.status).toBe('sent');

			h.clock.now += SENT_STALE_MS + 1;
			expect(await h.run(resumeOrganizerIntentsJob)).toMatchObject({ items: 1 });
			expect(intents(h)[0]).toMatchObject({ status: 'confirmed', attempts: 1 });
			expect(intents(h)[0]!.lichessId).toBe(
				h.mock.data.arenas.find((a) => a.id.startsWith('mk'))!.id
			);
			expect(writes(h.mock)).toHaveLength(1); // never re-sent
			expect(
				h.db.select().from(tournament).where(eq(tournament.createdByPortal, true)).all()
			).toHaveLength(1);
		});
	});

	describe('timeouts', () => {
		it('a lost response is reconciled by marker, never re-sent', async () => {
			h.mock.behaviour.loseResponse = { count: 1 };
			const r = await createSeasonTournament(h.ctx(), plan(), 'a');
			expect(r.status).toBe('confirmed');
			expect(writes(h.mock)).toHaveLength(1);
			expect(intents(h)[0]).toMatchObject({ status: 'confirmed', attempts: 1 });
			expect(
				h.db.select().from(tournament).where(eq(tournament.createdByPortal, true)).all()
			).toHaveLength(1);
		});

		it('a timeout where the call did reach Lichess is reconciled (swiss: by name and start)', async () => {
			const lossy = withClient(h.client, {
				createSwiss: async (...args) => {
					await h.client.createSwiss(
						...(args as Parameters<typeof h.client.createSwiss>)
					);
					return timeout();
				}
			});
			const r = await createSeasonTournament(
				h.ctx({ client: lossy }),
				plan(swissSpec()),
				'a'
			);
			expect(r.status).toBe('confirmed');
			expect(writes(h.mock)).toHaveLength(1);
		});

		it('a timeout where nothing was created retries after a backoff, once reconciled empty', async () => {
			let calls = 0;
			const flaky = withClient(h.client, {
				createArena: async (...args) => {
					if (++calls === 1) return timeout();
					return h.client.createArena(
						...(args as Parameters<typeof h.client.createArena>)
					);
				}
			});
			const ctx = h.ctx({ client: flaky });
			const first = await createSeasonTournament(ctx, plan(), 'a');
			expect(first).toMatchObject({ status: 'pending', reason: 'unknown_outcome' });
			expect(intents(h)[0]).toMatchObject({ status: 'planned', attempts: 1 });
			expect(writes(h.mock)).toHaveLength(0);

			expect(await h.run(resumeOrganizerIntentsJob)).toMatchObject({ items: 0 }); // backoff
			h.clock.now += RETRY_BACKOFF_MS;
			const job = { ...resumeOrganizerIntentsJob };
			const done = await job.run({ ...h.context(), client: flaky });
			expect(done).toMatchObject({ items: 1 });
			expect(intents(h)[0]).toMatchObject({ status: 'confirmed', attempts: 2 });
			expect(writes(h.mock)).toHaveLength(1);
		});

		it('retries are bounded: the intent is abandoned after the maximum attempts', async () => {
			const down = withClient(h.client, { createArena: () => timeout() });
			const ctx = h.ctx({ client: down });
			await createSeasonTournament(ctx, plan(), 'a');
			for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
				h.clock.now += RETRY_BACKOFF_MS * (MAX_ATTEMPTS + 1);
				await resumeOrganizerIntentsJob.run({ ...h.context(), client: down });
			}
			expect(intents(h)[0]).toMatchObject({ status: 'abandoned', attempts: MAX_ATTEMPTS });
			expect(auditActions()).toContain('organizer.create_arena.abandoned');
			const after = await createSeasonTournament(ctx, plan(), 'a');
			expect(after.status).toBe('abandoned');
		});

		it('a definite 4xx marks the intent failed and releases the quota slot', async () => {
			const refusing = withClient(h.client, {
				createArena: () => {
					throw new LichessError('http', 'Lichess answered 400', { status: 400 });
				}
			});
			const r = await createSeasonTournament(h.ctx({ client: refusing }), plan(), 'a');
			expect(r).toMatchObject({ status: 'failed', error: 'Lichess answered 400' });
			expect(
				h.db.$client
					.prepare(`SELECT value FROM sync_state WHERE key LIKE 'organizer_quota%'`)
					.get()
			).toEqual({
				value: '0'
			});
			expect(auditActions()).toContain('organizer.create_arena.failed');
		});
	});

	describe('forged markers', () => {
		const forge = (createdBy: string) => {
			const [row] = intents(h);
			h.mock.data.arenas.push({
				kind: 'arena',
				id: 'forged01',
				createdBy,
				fullName: 'Blitz Arena 1 Arena',
				minutes: 60,
				clock: { limit: 300, increment: 0 },
				startsAt: arenaSpec().startsAt,
				status: 10,
				description: `Join here! ${row!.marker}`,
				results: [],
				games: []
			});
		};
		const unreachable = () => withClient(h.client, { createArena: () => timeout() });

		it('a tournament by someone else carrying the marker is never confirmed', async () => {
			await createSeasonTournament(h.ctx({ client: unreachable() }), plan(), 'a');
			forge('mallory');
			const out = await resumeOrganizerIntentsJob.run({
				...h.context(),
				client: unreachable()
			});
			expect(out).toMatchObject({ items: 0 });
			expect(intents(h)[0]!.status).not.toBe('confirmed');
			expect(intents(h)[0]!.lichessId).toBeNull();
			expect(
				h.db.select().from(tournament).where(eq(tournament.lichessId, 'forged01')).get()
			).toBeUndefined();
		});

		it('even when the list filter is ignored, the creator is checked client side', async () => {
			await createSeasonTournament(h.ctx({ client: unreachable() }), plan(), 'a');
			forge('mallory');
			const unfiltered = withClient(h.client, {
				createArena: () => timeout(),
				teamArenas: (teamId, onItem, options) =>
					h.client.teamArenas(teamId, onItem, { ...options, createdBy: undefined })
			});
			h.clock.now += RETRY_BACKOFF_MS;
			await resumeOrganizerIntentsJob.run({ ...h.context(), client: unfiltered });
			expect(intents(h)[0]!.status).not.toBe('confirmed');
		});

		it('the organizer own tournament with the right marker is confirmed', async () => {
			await createSeasonTournament(h.ctx({ client: unreachable() }), plan(), 'a');
			forge(ORGANIZER);
			h.clock.now += RETRY_BACKOFF_MS;
			await resumeOrganizerIntentsJob.run({ ...h.context(), client: unreachable() });
			expect(intents(h)[0]).toMatchObject({ status: 'confirmed', lichessId: 'forged01' });
		});
	});

	describe('allow-list', () => {
		const prize = () => arenaSpec({ prizeDeciding: true, name: 'Season Final' });
		const sentList = () =>
			new URLSearchParams(writes(h.mock)[0]!.body).get('conditions.allowList');

		it('is generated from the active, unflagged participants', async () => {
			h.db
				.update(seasonParticipant)
				.set({ status: 'removed' })
				.where(eq(seasonParticipant.userId, 'dave'))
				.run();
			h.db.update(user).set({ tosViolation: true }).where(eq(user.lichessId, 'carol')).run();
			const r = await createSeasonTournament(h.ctx(), plan(prize()), 'a');
			expect(r.status).toBe('confirmed');
			expect(sentList()).toBe('alice,bob');
			const audit = h.db.select().from(auditLog).all();
			expect(JSON.stringify(audit)).not.toContain('alice'); // sizes only
		});

		it('refuses a list over the limit and an empty one, before any call', async () => {
			expect(
				await createSeasonTournament(h.ctx({ allowListMax: 3 }), plan(prize()), 'a')
			).toEqual({ status: 'refused', errors: ['allow_list_too_long'] });
			h.db.update(seasonParticipant).set({ status: 'removed' }).run();
			expect(await createSeasonTournament(h.ctx(), plan(prize()), 'a')).toEqual({
				status: 'refused',
				errors: ['allow_list_empty']
			});
			expect(h.mock.requests).toEqual([]);
		});
	});

	it('a private tournament sends the password and uses the private quota', async () => {
		const r = await createSeasonTournament(
			h.ctx(),
			plan(arenaSpec({ password: 'entry' })),
			'a'
		);
		expect(r.status).toBe('confirmed');
		expect(new URLSearchParams(writes(h.mock)[0]!.body).get('password')).toBe('entry');
		expect(h.mock.created).toEqual({ public: 0, private: 1 });
		expect(
			h.db.$client
				.prepare(
					`SELECT value FROM sync_state WHERE key = 'organizer_quota:private:2026-11-17'`
				)
				.get()
		).toEqual({ value: '1' });
	});
});
