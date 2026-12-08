import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { appeal, flagReport, seasonStanding } from '../../src/lib/server/db/schema.ts';
import {
	APPEAL_MAX_FILINGS,
	getMyAppeal,
	createAppeal,
	decideAppeal,
	listAppeals,
	withdrawAppeal
} from '../../src/lib/server/participation/index.ts';
import {
	DAY,
	NOW,
	SEASON_ID,
	addParticipant,
	addSeason,
	addUser,
	auditActions,
	newDb
} from './helpers.ts';

const [ALICE, BOB, CAROL, DAVE, ZED] = [1, 2, 3, 4, 99];

let db: Db;
beforeEach(() => {
	db = newDb();
	addSeason(db, { status: 'review', reviewEndsAt: NOW + 5 * DAY });
	addUser(db, ALICE, { name: 'Alice' });
	addUser(db, BOB, { name: 'Bob' });
	addUser(db, CAROL, { name: 'Carol' });
	addUser(db, DAVE, { name: 'Dave' });
	addParticipant(db, ALICE, 'dq');
	addParticipant(db, BOB, 'active');
	addParticipant(db, CAROL, 'active');
	addParticipant(db, DAVE, 'removed');
});
afterEach(() => db.$client.close());

const create = (userId: number, text = 'please review', at = NOW) =>
	createAppeal(db, { seasonId: SEASON_ID, userId, text }, at);
const rank = (userId: number, rankValue: number) =>
	db
		.insert(seasonStanding)
		.values({
			seasonId: SEASON_ID,
			userId,
			points: 1,
			breakdown: [],
			rank: rankValue,
			computedAt: NOW
		})
		.run();

describe('createAppeal', () => {
	it('lets an excluded player appeal until the review window ends', () => {
		const result = create(ALICE);
		expect(result).toMatchObject({ ok: true, deadlineAt: NOW + 5 * DAY });
		expect(db.select().from(appeal).get()).toMatchObject({
			status: 'open',
			userId: ALICE,
			deadlineAt: NOW + 5 * DAY
		});
		expect(auditActions(db)).toEqual(['appeal.create']);
	});

	it.each([
		['removed', DAVE],
		['disabled account', BOB]
	])('allows %s', (_label, userId) => {
		if (userId === BOB) db.$client.exec(`UPDATE user SET disabled = 1 WHERE id = ${BOB}`);
		expect(create(userId)).toMatchObject({ ok: true });
	});

	it('allows a player with an open flag report', () => {
		db.insert(flagReport)
			.values({
				id: 'f1',
				seasonId: SEASON_ID,
				userId: BOB,
				note: 'n',
				createdBy: 'sync',
				createdAt: NOW
			})
			.run();
		expect(create(BOB)).toMatchObject({ ok: true });
	});

	it('allows the top 20 but not rank 21', () => {
		rank(BOB, 20);
		rank(CAROL, 21);
		expect(create(BOB)).toMatchObject({ ok: true });
		expect(create(CAROL)).toEqual({ ok: false, error: 'not_entitled' });
	});

	it('closes at the deadline and outside review', () => {
		expect(create(ALICE, 'x', NOW + 5 * DAY - 1)).toMatchObject({ ok: true });
		expect(create(DAVE, 'x', NOW + 5 * DAY)).toEqual({ ok: false, error: 'window_closed' });
		db.$client.exec("UPDATE season SET status = 'live'");
		expect(create(DAVE)).toEqual({ ok: false, error: 'not_in_review' });
		db.$client.exec("UPDATE season SET status = 'final'");
		expect(create(DAVE)).toEqual({ ok: false, error: 'not_in_review' });
	});

	it('needs a review deadline', () => {
		db.$client.exec('UPDATE season SET review_ends_at = NULL');
		expect(create(ALICE)).toEqual({ ok: false, error: 'no_deadline' });
	});

	it('allows one live appeal per user per season: open or decided blocks a new one', () => {
		const first = create(ALICE);
		expect(create(ALICE)).toEqual({ ok: false, error: 'already_open' });
		if (!first.ok) throw new Error('first');
		decideAppeal(
			db,
			{ appealId: first.appealId, decision: 'reject', reply: 'no' },
			'admin',
			NOW
		);
		expect(create(ALICE)).toEqual({ ok: false, error: 'already_decided' });
		expect(db.select().from(appeal).all()).toHaveLength(1);
	});

	it('the database says the same: two non-withdrawn appeals of one player cannot exist', () => {
		const first = create(ALICE);
		if (!first.ok) throw new Error('first');
		const row = db.select().from(appeal).get()!;
		expect(() =>
			db
				.insert(appeal)
				.values({ ...row, id: 'second' })
				.run()
		).toThrow(/UNIQUE/);
	});

	it('a withdrawn appeal frees the slot, a limited number of times', () => {
		for (let i = 0; i < APPEAL_MAX_FILINGS; i++) {
			const filed = create(ALICE);
			if (!filed.ok) throw new Error(`filing ${i}`);
			expect(
				withdrawAppeal(db, { appealId: filed.appealId, userId: ALICE }, NOW + i)
			).toEqual({
				ok: true
			});
		}
		expect(create(ALICE)).toEqual({ ok: false, error: 'refile_limit' });
		expect(db.select().from(appeal).all()).toHaveLength(APPEAL_MAX_FILINGS);
	});

	it('getMyAppeal returns the live appeal, else the latest withdrawn one, else null', () => {
		expect(getMyAppeal(db, SEASON_ID, ALICE)).toBeNull();
		const first = create(ALICE);
		if (!first.ok) throw new Error('first');
		withdrawAppeal(db, { appealId: first.appealId, userId: ALICE }, NOW + 1);
		expect(getMyAppeal(db, SEASON_ID, ALICE)?.id).toBe(first.appealId);
		const second = create(ALICE);
		if (!second.ok) throw new Error('second');
		expect(getMyAppeal(db, SEASON_ID, ALICE)?.id).toBe(second.appealId);
		expect(getMyAppeal(db, SEASON_ID, BOB)).toBeNull();
	});

	it('refuses outsiders, long and empty texts', () => {
		expect(create(ZED)).toEqual({ ok: false, error: 'not_participant' });
		expect(create(ALICE, 'x'.repeat(2001))).toEqual({ ok: false, error: 'invalid_input' });
		expect(create(ALICE, '   ')).toEqual({ ok: false, error: 'invalid_input' });
		expect(create(ALICE, 'x'.repeat(2000))).toMatchObject({ ok: true });
	});

	it('refuses a participant without a ground to appeal', () => {
		expect(create(BOB)).toEqual({ ok: false, error: 'not_entitled' });
		expect(db.select().from(appeal).all()).toEqual([]);
	});
});

describe('decideAppeal', () => {
	const open = (userId: number) => {
		const result = create(userId);
		if (!result.ok) throw new Error('create');
		return result.appealId;
	};
	const decide = (appealId: string, decision: 'accept' | 'reject', reply = 'reply') =>
		decideAppeal(db, { appealId, decision, reply }, 'admin', NOW + 1);

	it('accepting returns the follow-up and applies nothing itself', () => {
		const id = open(ALICE);
		expect(decide(id, 'accept')).toEqual({
			ok: true,
			followUp: { type: 'reinstate_participant', seasonId: SEASON_ID, userId: ALICE }
		});
		expect(db.select().from(appeal).where(eq(appeal.id, id)).get()).toMatchObject({
			status: 'accepted',
			decision: 'accept',
			decidedBy: 'admin',
			decidedAt: NOW + 1,
			reply: 'reply'
		});
		expect(
			db.$client.prepare('SELECT status FROM season_participant WHERE user_id = ?').get(ALICE)
		).toEqual({
			status: 'dq'
		});
		expect(auditActions(db)).toEqual(['appeal.create', 'appeal.decide']);
	});

	it('picks the follow-up from the ground of the appeal', () => {
		db.$client.exec(`UPDATE user SET disabled = 1 WHERE id = ${BOB}`);
		expect(decide(open(BOB), 'accept')).toMatchObject({ followUp: { type: 'clear_flag' } });
		rank(CAROL, 3);
		expect(decide(open(CAROL), 'accept')).toMatchObject({
			followUp: { type: 'review_standing' }
		});
	});

	it('rejecting has no follow-up', () => {
		expect(decide(open(ALICE), 'reject')).toEqual({ ok: true, followUp: null });
	});

	it('decides once (CAS) and needs a reply', () => {
		const id = open(ALICE);
		expect(decide(id, 'accept', ' ')).toEqual({ ok: false, error: 'invalid_input' });
		expect(decide(id, 'reject')).toMatchObject({ ok: true });
		expect(decide(id, 'accept')).toEqual({ ok: false, error: 'not_open' });
		expect(decide('missing', 'accept')).toEqual({ ok: false, error: 'unknown_appeal' });
		expect(auditActions(db).filter((a) => a === 'appeal.decide')).toHaveLength(1);
	});
});

describe('withdraw and list', () => {
	it('the appellant withdraws an open appeal; the admin lists them', () => {
		const result = create(ALICE);
		if (!result.ok) throw new Error('create');
		expect(withdrawAppeal(db, { appealId: result.appealId, userId: BOB }, NOW)).toEqual({
			ok: false,
			error: 'unknown_appeal'
		});
		expect(withdrawAppeal(db, { appealId: result.appealId, userId: ALICE }, NOW)).toEqual({
			ok: true
		});
		expect(withdrawAppeal(db, { appealId: result.appealId, userId: ALICE }, NOW)).toEqual({
			ok: false,
			error: 'not_open'
		});
		create(DAVE);
		expect(
			listAppeals(db, SEASON_ID)
				.map((a) => [a.displayName, a.status])
				.sort()
		).toEqual([
			['Alice', 'withdrawn'],
			['Dave', 'open']
		]);
		expect(listAppeals(db, SEASON_ID, 'open')).toHaveLength(1);
		expect(auditActions(db)).toContain('appeal.withdraw');
	});
});
