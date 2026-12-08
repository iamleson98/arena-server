import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import {
	ACTIVITY_INTERVAL_MS,
	createSession,
	resolveSession,
	revokeAllSessions,
	revokeSession,
	sessionLimits,
	type Activity
} from '../../src/lib/server/auth/sessions.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { identity, session, user } from '../../src/lib/server/db/schema.ts';
import { memoryDb, seedUser } from './harness.ts';

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NO_ADMINS: ReadonlySet<number> = new Set();
const ADMINS: ReadonlySet<number> = new Set([7]);

/** A person's own action (a navigation) and a background poll. */
const PERSON: Activity = { slide: true, adminPath: false };
const POLL: Activity = { slide: false, adminPath: false };
const ADMIN_PAGE: Activity = { slide: true, adminPath: true };

let db: Db;
beforeEach(() => {
	db = memoryDb();
	seedUser(db, 7);
});

const open = (userId = 7, admin = false, now = T0) =>
	createSession(db, { userId, admin, userAgent: 'ua', now });

const rowOf = (token: string) =>
	db
		.select()
		.from(session)
		.where(eq(session.id, sha256Hex(token)))
		.get();

const resolve = (token: string, now: number, activity: Activity = PERSON, admins = NO_ADMINS) =>
	resolveSession(db, token, admins, now, activity);

describe('createSession', () => {
	it('stores only the SHA-256 of a 256-bit token and no client address', () => {
		const { token, maxAgeSeconds } = open();
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const rows = db.select().from(session).all();
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(sha256Hex(token));
		expect(JSON.stringify(rows)).not.toContain(token);
		expect(rows[0]).toMatchObject({
			userId: 7,
			createdAt: T0,
			lastSeenAt: T0,
			expiresAt: T0 + 30 * DAY,
			ipHash: null,
			adminVerifiedUntil: null,
			adminActiveAt: null
		});
		expect(maxAgeSeconds).toBe(90 * 24 * 3600);
	});

	it('gives an admin session its hard lifetime as the cookie age', () => {
		const { token, maxAgeSeconds, expiresAt } = open(7, true);
		expect(maxAgeSeconds).toBe(8 * 3600);
		expect(expiresAt).toBe(T0 + 8 * HOUR);
		expect(rowOf(token)?.adminActiveAt).toBe(T0);
	});

	it('gives every session its own token and purges the expired ones', () => {
		const old = open(7, false, T0 - 31 * DAY);
		const fresh = open();
		expect(fresh.token).not.toBe(old.token);
		expect(rowOf(old.token)).toBeUndefined();
		expect(db.select().from(session).all()).toHaveLength(1);
	});
});

describe("resolveSession: sliding only on a person's own action", () => {
	it('resolves a live session and throttles last_seen to once a minute', () => {
		const { token } = open();
		expect(resolve(token, T0 + 10_000).status).toBe('valid');
		expect(rowOf(token)?.lastSeenAt).toBe(T0);

		const second = resolve(token, T0 + ACTIVITY_INTERVAL_MS);
		expect(second).toMatchObject({
			status: 'valid',
			session: { expiresAt: T0 + MINUTE + 30 * DAY }
		});
		expect(rowOf(token)).toMatchObject({
			lastSeenAt: T0 + MINUTE,
			expiresAt: T0 + MINUTE + 30 * DAY
		});

		resolve(token, T0 + MINUTE + 30_000);
		expect(rowOf(token)?.lastSeenAt).toBe(T0 + MINUTE);
	});

	it('does not slide on a background poll: nothing is written', () => {
		const { token } = open();
		const before = rowOf(token);
		for (let minute = 1; minute < 60; minute++) {
			expect(resolve(token, T0 + minute * MINUTE, POLL).status).toBe('valid');
		}
		expect(rowOf(token)).toEqual(before);
	});

	it('lets polling alone run a player session out after 30 days', () => {
		const { token } = open();
		for (let day = 1; day < 30; day++) resolve(token, T0 + day * DAY, POLL);
		expect(resolve(token, T0 + 30 * DAY, POLL).status).toBe('invalid');
		expect(rowOf(token)).toBeUndefined();
	});

	it('exposes the user, roles and an unprivileged session', () => {
		const { token } = open();
		const resolved = resolve(token, T0 + 1);
		if (resolved.status !== 'valid') throw new Error('expected a live session');
		expect(resolved.user).toMatchObject({
			id: 7,
			displayName: 'player7',
			emailVerified: false,
			roles: ['player'],
			permissions: ['season:join']
		});
		expect(resolved.session).toMatchObject({ userId: 7, adminVerifiedUntil: null });
	});

	it('reports a proven email address (any identity with a verified address)', () => {
		const { token } = open();
		db.insert(identity)
			.values({
				provider: 'password',
				subject: 'p7@example.org',
				userId: 7,
				email: 'p7@example.org',
				emailVerifiedAt: T0,
				createdAt: T0
			})
			.run();
		const resolved = resolve(token, T0 + 1);
		if (resolved.status !== 'valid') throw new Error('expected a live session');
		expect(resolved.user.emailVerified).toBe(true);
	});

	it('expires after 30 idle days and deletes the row', () => {
		const { token } = open();
		expect(resolve(token, T0 + 30 * DAY - 1).status).toBe('valid');
		const idleFrom = T0 + 30 * DAY - 1; // that visit slid it
		expect(resolve(token, idleFrom + 30 * DAY).status).toBe('invalid');
		expect(rowOf(token)).toBeUndefined();
	});

	it('slides with use but never past 90 days from creation', () => {
		const { token } = open();
		for (const day of [25, 50, 75]) expect(resolve(token, T0 + day * DAY).status).toBe('valid');
		const nearEnd = resolve(token, T0 + 89 * DAY);
		expect(nearEnd).toMatchObject({ status: 'valid', session: { expiresAt: T0 + 90 * DAY } });
		expect(rowOf(token)?.expiresAt).toBe(T0 + 90 * DAY);
		expect(resolve(token, T0 + 90 * DAY).status).toBe('invalid');
		expect(rowOf(token)).toBeUndefined();
	});

	it('rejects unknown, malformed and altered tokens without touching rows', () => {
		const { token } = open();
		for (const bad of [
			'',
			'x',
			'a'.repeat(43),
			`${token}x`,
			token.slice(1),
			`${token.slice(0, 42)}!`
		]) {
			expect(resolve(bad, T0 + 1).status, bad).toBe('invalid');
		}
		expect(db.select().from(session).all()).toHaveLength(1);
	});
});

describe('resolveSession: admin sessions', () => {
	it('limits admins to 1 h without an /admin request and 8 h in all', () => {
		expect(sessionLimits(true)).toEqual({ idleMs: HOUR, absoluteMs: 8 * HOUR });
		const idle = open(7, true);
		expect(resolve(idle.token, T0 + HOUR, ADMIN_PAGE, ADMINS).status).toBe('invalid');

		const busy = open(7, true);
		for (let minute = 30; minute < 450; minute += 30) {
			expect(resolve(busy.token, T0 + minute * MINUTE, ADMIN_PAGE, ADMINS).status).toBe(
				'valid'
			);
		}
		expect(resolve(busy.token, T0 + 450 * MINUTE, ADMIN_PAGE, ADMINS).status).toBe('valid');
		expect(resolve(busy.token, T0 + 8 * HOUR, ADMIN_PAGE, ADMINS).status).toBe('invalid');
	});

	it('tracks admin_active_at only from /admin requests, throttled', () => {
		const { token } = open(7, true);
		resolve(token, T0 + 5 * MINUTE, PERSON, ADMINS); // a navigation elsewhere: not admin activity
		expect(rowOf(token)?.adminActiveAt).toBe(T0);
		resolve(token, T0 + 10 * MINUTE, ADMIN_PAGE, ADMINS);
		expect(rowOf(token)?.adminActiveAt).toBe(T0 + 10 * MINUTE);
		resolve(token, T0 + 10 * MINUTE + 5000, ADMIN_PAGE, ADMINS);
		expect(rowOf(token)?.adminActiveAt).toBe(T0 + 10 * MINUTE);
	});

	it('is not kept alive by polling or navigating outside /admin', () => {
		const { token } = open(7, true);
		for (let minute = 1; minute < 60; minute++) {
			expect(
				resolve(token, T0 + minute * MINUTE, minute % 2 ? POLL : PERSON, ADMINS).status
			).toBe('valid');
		}
		expect(resolve(token, T0 + HOUR, PERSON, ADMINS).status).toBe('invalid');
	});

	it('applies the admin limits to a session opened before the user became an admin', () => {
		const { token } = open();
		expect(resolve(token, T0 + 2 * HOUR, PERSON, ADMINS).status).toBe('invalid');
	});
});

describe('revocation', () => {
	it('signs out one session', () => {
		const a = open();
		const b = open();
		revokeSession(db, sha256Hex(a.token));
		expect(resolve(a.token, T0 + 1).status).toBe('invalid');
		expect(resolve(b.token, T0 + 1).status).toBe('valid');
	});

	it('signs out everywhere: all the user sessions, nobody else', () => {
		seedUser(db, 8);
		const mine = [open(), open(), open()];
		const theirs = open(8);
		expect(revokeAllSessions(db, 7)).toBe(3);
		for (const { token } of mine) expect(resolve(token, T0 + 1).status).toBe('invalid');
		expect(resolve(theirs.token, T0 + 1).status).toBe('valid');
	});

	it('signs out a disabled user and revokes all their sessions on the next request', () => {
		const a = open();
		const b = open();
		db.update(user).set({ disabled: true }).where(eq(user.id, 7)).run();
		expect(resolve(a.token, T0 + 1, POLL).status).toBe('invalid');
		expect(rowOf(b.token)).toBeUndefined();
		expect(db.select().from(session).all()).toHaveLength(0);
	});
});
