import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	dashboardAuditRow,
	isFairPlayAction
} from '../../src/lib/features/admin/dashboard/redact.ts';
import { outbox } from '../../src/lib/server/db/schema.ts';
import { SPONSOR_PURGE_PATHS } from '../../src/lib/server/standings/purge.ts';
import { Semaphore, MediaError } from '../../src/lib/server/sponsors/media.ts';
import {
	createSponsor,
	deleteSponsor,
	reorder,
	setActive,
	updateSponsor
} from '../../src/lib/server/sponsors/service.ts';
import { tempDb, type TestDb } from '../standings/world.ts';

describe('the landing page does not name players in fair-play actions', () => {
	it('strips the target of a disqualification, a flag, an appeal or a trophy, and only those', () => {
		for (const action of [
			'season.disqualify',
			'season.reinstate',
			'season.tie_decision',
			'participation.remove',
			'trophy.revoke',
			'trophy.award',
			'flag.dismiss',
			'appeal.decide',
			'appeal.follow_up',
			'podium.provisional_changed'
		]) {
			expect(isFairPlayAction(action), action).toBe(true);
			expect(dashboardAuditRow({ action, target: 'alice', seq: 1 }).target).toBeNull();
		}
		for (const action of [
			'season.create',
			'sponsor.update',
			'rules.publish',
			'invite.create'
		]) {
			expect(dashboardAuditRow({ action, target: 'x', seq: 1 }).target).toBe('x');
		}
	});
});

describe('sponsor mutations purge the Cloudflare cache in the same transaction', () => {
	let t: TestDb;
	beforeEach(() => {
		t = tempDb();
	});
	afterEach(() => t.close());
	const purges = () =>
		t.db
			.select()
			.from(outbox)
			.all()
			.filter((o) => o.kind === 'cf_purge');

	it('queues the sponsor paths once per change, and nothing for a change that changed nothing', () => {
		const at = Date.UTC(2026, 5, 1, 12);
		const { id } = createSponsor(
			t.db,
			'boss',
			{ name: 'AA', tier: 'gold', linkUrl: 'https://a.example.com' },
			at
		);
		expect(purges()).toHaveLength(1);
		expect(purges()[0]!.payload).toEqual({ paths: [...SPONSOR_PURGE_PATHS] });
		expect(SPONSOR_PURGE_PATHS).toEqual([
			'/',
			'/en',
			'/sponsors',
			'/en/sponsors',
			'/api/sponsors'
		]);
		expect(purges()[0]!.dedupeKey).toBe(`cf_purge:sponsors:${at}`);

		expect(updateSponsor(t.db, 'boss', id, { name: 'AA' }, at + 1)).toEqual({ changed: false });
		expect(purges()).toHaveLength(1);
		updateSponsor(t.db, 'boss', id, { name: 'BB' }, at + 2);
		setActive(t.db, 'boss', id, false, at + 3);
		expect(setActive(t.db, 'boss', id, false, at + 4)).toBe(false);
		const other = createSponsor(
			t.db,
			'boss',
			{ name: 'CC', tier: 'silver', linkUrl: 'https://c.example.com' },
			at + 5
		).id;
		reorder(t.db, 'boss', [other, id], at + 6);
		deleteSponsor(t.db, 'boss', other, { now: at + 7, reason: 'contract ended' });
		expect(purges().map((p) => p.dedupeKey)).toEqual([
			`cf_purge:sponsors:${at}`,
			`cf_purge:sponsors:${at + 2}`,
			`cf_purge:sponsors:${at + 3}`,
			`cf_purge:sponsors:${at + 5}`,
			`cf_purge:sponsors:${at + 6}`,
			`cf_purge:sponsors:${at + 7}`
		]);
	});

	it('a failing change leaves no purge behind', () => {
		expect(() => updateSponsor(t.db, 'boss', 'ghost', { name: 'x2' })).toThrow();
		expect(purges()).toHaveLength(0);
	});
});

describe('the logo decode semaphore', () => {
	const deferred = () => {
		let resolve!: () => void;
		const promise = new Promise<void>((r) => (resolve = r));
		return { promise, resolve };
	};
	const tick = () => new Promise((r) => setTimeout(r, 5));

	it('keeps its slot until an abandoned (timed-out) decode settles', async () => {
		const slot = new Semaphore();
		const native = deferred(); // the decode, still running in the library after the caller gave up
		const started: string[] = [];
		const first = slot.run(() => {
			started.push('first');
			return {
				result: Promise.reject(new MediaError('timeout')),
				settled: native.promise
			};
		});
		await expect(first).rejects.toMatchObject({ code: 'timeout' });
		const second = slot.run(() => {
			started.push('second');
			return { result: Promise.resolve('done'), settled: Promise.resolve() };
		});
		await tick();
		expect(started).toEqual(['first']); // the caller was answered, the second upload still waits
		native.resolve();
		await expect(second).resolves.toBe('done');
		expect(started).toEqual(['first', 'second']);
	});

	it('hands the slot on after a normal decode, and refuses when too many wait', async () => {
		const slot = new Semaphore();
		const gate = deferred();
		const running = slot.run(() => ({
			result: gate.promise.then(() => 1),
			settled: gate.promise
		}));
		const queued = Array.from({ length: 8 }, () =>
			slot.run(() => ({ result: Promise.resolve(2), settled: Promise.resolve() }))
		);
		const results = await Promise.allSettled([
			slot.run(() => ({ result: Promise.resolve(3), settled: Promise.resolve() })),
			slot.run(() => ({ result: Promise.resolve(3), settled: Promise.resolve() })),
			slot.run(() => ({ result: Promise.resolve(3), settled: Promise.resolve() }))
		]);
		expect(results.some((r) => r.status === 'rejected')).toBe(true); // the line is bounded
		gate.resolve();
		await expect(running).resolves.toBe(1);
		await Promise.allSettled(queued);
	});
});
