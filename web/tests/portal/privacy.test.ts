import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	appeal,
	announcement,
	flagReport,
	session,
	sponsor,
	trophy
} from '../../src/lib/server/db/schema.ts';
import {
	getChampions,
	getHome,
	getPlayer,
	getRules,
	getSeasonBanner,
	getStandings,
	getTournament,
	getTournamentList
} from '../../src/lib/server/portal/index.ts';
import { recomputeSeason } from '../../src/lib/server/standings/recompute.ts';
import { addTournament, tempDb, type TestDb } from '../standings/world.ts';
import { NOW, SEASON_ID, addRunning, liveWorld, nameOf } from './helpers.ts';

// The public read models carry public data only, players by display name: whatever private data
// the database holds (a user id, a birth date, a private sponsor amount, session ids and hashes, a participant's removal reason, a flag note,
// an appeal text) must appear nowhere in their JSON, whatever its value.

let t: TestDb;
let users: number[];
beforeAll(() => {
	t = tempDb();
	users = liveWorld(t, 12).users;
	addTournament(t.db, 'soon', { startsAt: NOW + 86_400_000, status: 'created' });
	addRunning(t.db, users);
	t.db
		.insert(sponsor)
		.values([
			{
				id: 'private',
				name: 'Private',
				tier: 'gold',
				linkUrl: 'https://example.com',
				createdAt: 1,
				amount: 1,
				showAmount: false
			},
			{
				id: 'shown',
				name: 'Shown',
				tier: 'title',
				linkUrl: 'https://example.com',
				createdAt: 1,
				amount: 5_000,
				showAmount: true
			}
		])
		.run();
	t.db
		.insert(announcement)
		.values({ id: 'a', textVi: 'a', textEn: 'a', startsAt: 1, authorId: 'owner', createdAt: 1 })
		.run();
	t.db
		.insert(trophy)
		.values({ id: 'tr', seasonId: SEASON_ID, userId: users[0]!, rank: 1, awardedAt: NOW })
		.run();
	t.db
		.insert(session)
		.values({ id: 's', userId: users[1]!, createdAt: 1, expiresAt: NOW * 2, lastSeenAt: 1 })
		.run();
	t.db
		.insert(flagReport)
		.values({
			id: 'f',
			seasonId: SEASON_ID,
			userId: users[2]!,
			note: '',
			createdBy: 'sync',
			createdAt: 1
		})
		.run();
	t.db
		.insert(appeal)
		.values({
			id: 'ap',
			seasonId: SEASON_ID,
			userId: users[3]!,
			text: '',
			deadlineAt: NOW,
			createdAt: 1
		})
		.run();
});
afterAll(() => t.close());

const everything = (): string =>
	JSON.stringify([
		getSeasonBanner(t.db, NOW),
		getHome(t.db, NOW),
		getChampions(t.db, NOW),
		getRules(t.db, undefined, NOW),
		getStandings(t.db, { pageSize: 100 }, NOW),
		getStandings(t.db, { q: 'u' }, NOW),
		getTournamentList(t.db, { status: 'all', pageSize: 100 }, NOW),
		...['t1', 't3', 'run1', 'soon'].map((id) =>
			getTournament(t.db, id, { pageSize: 100 }, NOW)
		),
		...users.map((id) => getPlayer(t.db, nameOf(id), NOW))
	]);

/** Every key of every object in the JSON. */
const keysOf = (json: string): Set<string> => {
	const keys = new Set<string>();
	JSON.parse(json, function (key) {
		if (key !== '' && !Array.isArray(this)) keys.add(key);
		return this[key];
	});
	return keys;
};

const secret = fc.stringMatching(/^[A-Z0-9]{16}$/).map((s) => `SECRET${s}`);

describe('public read models never carry private data', () => {
	it('keeps a sponsor amount private unless it is shown, and never lists private columns or user ids', () => {
		const json = everything();
		const keys = keysOf(json);
		for (const forbidden of [
			'userId',
			'birthDate',
			'nameKey',
			'sessionNetHash',
			'sessionId',
			'ipHash',
			'userAgent',
			'email',
			'note',
			'roles',
			'password',
			'token',
			'deadlineAt'
		]) {
			expect(keys.has(forbidden), forbidden).toBe(false);
		}
		const home = getHome(t.db, NOW);
		expect(home.sponsors.title[0]).toMatchObject({ id: 'shown', amount: 5_000 });
		expect(home.sponsors.gold[0]).not.toHaveProperty('amount');
	});

	it('leaks no planted secret, whatever its value', () => {
		fc.assert(
			fc.property(
				fc.record({
					amount: fc.integer({ min: 100_000_000, max: 900_000_000 }),
					reason: secret,
					note: secret,
					appealText: secret,
					sessionId: secret,
					ipHash: secret,
					net: secret,
					agent: secret,
					dqReason: secret
				}),
				(s) => {
					t.db.$client
						.prepare("UPDATE sponsor SET amount = ? WHERE id = 'private'")
						.run(s.amount);
					t.db.$client
						.prepare('UPDATE flag_report SET note = ? WHERE id = ?')
						.run(s.note, 'f');
					t.db.$client
						.prepare('UPDATE appeal SET text = ? WHERE id = ?')
						.run(s.appealText, 'ap');
					t.db.$client
						.prepare(
							'UPDATE session SET id = ?, ip_hash = ?, session_net_hash = ?, user_agent = ? WHERE user_id = ?'
						)
						.run(s.sessionId, s.ipHash, s.net, s.agent, users[1]);
					t.db.$client
						.prepare('UPDATE season_participant SET reason = ? WHERE user_id = ?')
						.run(s.reason, users[4]);
					t.db.$client
						.prepare(
							"UPDATE season_participant SET status = 'dq', reason = ? WHERE user_id = ?"
						)
						.run(s.dqReason, users[5]);
					const json = everything();
					for (const value of [
						s.reason,
						s.note,
						s.appealText,
						s.sessionId,
						s.ipHash,
						s.net,
						s.agent,
						s.dqReason
					]) {
						expect(json).not.toContain(value);
					}
					expect(json).not.toContain(String(s.amount));
				}
			),
			{ numRuns: 15 }
		);
	});

	it('gives a disqualified participant no profile and, once recomputed, no standings row', () => {
		recomputeSeason(t.db, SEASON_ID, NOW);
		expect(getPlayer(t.db, nameOf(users[5]!), NOW)).toBeNull();
		const names = getStandings(t.db, { pageSize: 100 }, NOW).rows.map((r) => r.name);
		expect(names).not.toContain(nameOf(users[5]!));
		expect(names).toContain(nameOf(users[4]!));
	});
});
