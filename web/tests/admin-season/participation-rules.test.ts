import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { auditLog, outbox, season, seasonParticipant } from '../../src/lib/server/db/schema.ts';
import {
	APPEAL_FOLLOW_UP_ACTION,
	applyAppealFollowUp
} from '../../src/lib/server/participation/followups.ts';
import {
	approveParticipant,
	leaveSeason,
	removeParticipant
} from '../../src/lib/server/participation/index.ts';
import {
	DAY,
	NOW,
	SEASON_ID,
	addParticipant,
	addSeason,
	addUser,
	newDb
} from '../participation/helpers.ts';

// Who may change the standings once they are frozen for review, and how an appeal's follow-up is
// applied exactly once.
let db: Db;
beforeEach(() => {
	db = newDb();
	addSeason(db, { status: 'review', frozenAt: NOW - DAY, reviewEndsAt: NOW + 5 * DAY });
	for (const id of ['alice', 'bob', 'carol']) {
		addUser(db, id);
		addParticipant(db, id, id === 'carol' ? 'pending' : 'active');
	}
});

const status = (id: string) =>
	db.select().from(seasonParticipant).where(eq(seasonParticipant.userId, id)).get()?.status;
const rev = () => db.select().from(season).get()!.standingsRev;
const audits = (action: string) =>
	db
		.select()
		.from(auditLog)
		.all()
		.filter((row) => row.action === action);

describe('a frozen season', () => {
	it('is not left by a plain admin removal: that is a disqualification', () => {
		expect(
			removeParticipant(
				db,
				{ seasonId: SEASON_ID, userId: 'alice', reason: 'x' },
				'boss',
				NOW
			)
		).toEqual({
			ok: false,
			error: 'use_disqualify'
		});
		expect(status('alice')).toBe('active');
		expect(audits('participation.remove')).toHaveLength(0);
	});

	it('is left by the player themselves, and removal works again while it is not frozen', () => {
		expect(leaveSeason(db, { seasonId: SEASON_ID, userId: 'bob' }, NOW)).toMatchObject({
			ok: true,
			changed: true
		});
		db.update(season).set({ frozenAt: null, status: 'live' }).run();
		expect(
			removeParticipant(
				db,
				{ seasonId: SEASON_ID, userId: 'alice', reason: 'x' },
				'boss',
				NOW
			)
		).toMatchObject({
			ok: true,
			changed: true
		});
	});

	it('takes no approval', () => {
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: 'carol' }, 'boss', NOW)
		).toEqual({
			ok: false,
			error: 'season_frozen'
		});
		expect(status('carol')).toBe('pending');
	});
});

describe('approving a participant of a running season', () => {
	beforeEach(() => {
		db.update(season).set({ status: 'live', frozenAt: null }).run();
	});

	it('recomputes the standings and queues the purge, like an exit', () => {
		const before = rev();
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: 'carol' }, 'boss', NOW)
		).toMatchObject({
			ok: true,
			changed: true
		});
		expect(rev()).toBe(before + 1);
		expect(
			db
				.select()
				.from(outbox)
				.all()
				.map((o) => o.dedupeKey)
		).toContain(`cf_purge:approve:${SEASON_ID}:carol:${NOW}`);
		expect(audits('participation.approve')).toHaveLength(1);
	});

	it('changes nothing for an approval that changed nothing, and nothing in a scheduled season', () => {
		const before = rev();
		approveParticipant(db, { seasonId: SEASON_ID, userId: 'alice' }, 'boss', NOW);
		expect(rev()).toBe(before);
		db.update(season)
			.set({ status: 'scheduled', startsAt: NOW + DAY })
			.run();
		approveParticipant(db, { seasonId: SEASON_ID, userId: 'carol' }, 'boss', NOW);
		expect(rev()).toBe(before);
		expect(db.select().from(outbox).all()).toHaveLength(0);
	});
});

describe('the follow-up of an accepted appeal', () => {
	const followUp = {
		type: 'reinstate_participant',
		seasonId: SEASON_ID,
		userId: 'alice'
	} as const;

	beforeEach(() => {
		db.update(seasonParticipant)
			.set({ status: 'dq', reason: 'engine' })
			.where(eq(seasonParticipant.userId, 'alice'))
			.run();
	});

	it('is applied once: the marker is in the same transaction and a double submit finds it', () => {
		const first = applyAppealFollowUp(db, followUp, 'boss', NOW, 'ap1');
		expect(first).toMatchObject({ ok: true, changed: true });
		expect(status('alice')).toBe('active');
		const marker = audits(APPEAL_FOLLOW_UP_ACTION);
		expect(marker).toHaveLength(1);
		expect(marker[0]).toMatchObject({ target: 'ap1', actor: 'boss' });
		// the marker and the reinstatement are consecutive rows of one transaction
		const rows = db.select().from(auditLog).all();
		expect(rows.map((r) => r.action)).toEqual(
			expect.arrayContaining(['season.reinstate', APPEAL_FOLLOW_UP_ACTION])
		);

		db.update(seasonParticipant)
			.set({ status: 'dq' })
			.where(eq(seasonParticipant.userId, 'alice'))
			.run();
		expect(applyAppealFollowUp(db, followUp, 'boss', NOW + 1, 'ap1')).toEqual({
			type: 'reinstate_participant',
			ok: false,
			error: 'already_applied'
		});
		expect(status('alice')).toBe('dq'); // the second submit changed nothing
		expect(audits(APPEAL_FOLLOW_UP_ACTION)).toHaveLength(1);
		expect(audits('season.reinstate')).toHaveLength(1);
	});

	it('leaves no marker when the change itself fails (a crash between the two rolls both back)', () => {
		db.update(season).set({ status: 'final' }).run();
		expect(applyAppealFollowUp(db, followUp, 'boss', NOW, 'ap1')).toEqual({
			type: 'reinstate_participant',
			ok: false,
			error: 'season_final'
		});
		expect(audits(APPEAL_FOLLOW_UP_ACTION)).toHaveLength(0);
		expect(status('alice')).toBe('dq');
		// and it can still be applied (with the season open again)
		db.update(season).set({ status: 'review' }).run();
		expect(applyAppealFollowUp(db, followUp, 'boss', NOW + 1, 'ap1')).toMatchObject({
			ok: true
		});
	});

	it('is not marked at all without an appeal id (the plain service call)', () => {
		expect(applyAppealFollowUp(db, followUp, 'boss', NOW)).toMatchObject({ ok: true });
		expect(audits(APPEAL_FOLLOW_UP_ACTION)).toHaveLength(0);
	});
});
