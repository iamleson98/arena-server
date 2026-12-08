import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { identity, session, user } from '../db/schema.ts';
import { randomToken, sha256Hex } from './crypto.ts';
import { buildAuthUser, type AuthSession, type AuthUser } from './roles.ts';

/** A database or an open transaction. */
export type Conn = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long a session lives. Players: 30 idle days (server-side, sliding) and 90 days in all.
 * Admins: 1 h without an `/admin/**` request and 8 h in all. The cookie is set once, at
 * sign-in, to `absoluteMs`; the cookie never slides, only the server-side expiry does.
 */
export const sessionLimits = (admin: boolean) =>
	admin
		? { idleMs: HOUR_MS, absoluteMs: 8 * HOUR_MS }
		: { idleMs: 30 * DAY_MS, absoluteMs: 90 * DAY_MS };

/** `last_seen_at` and `admin_active_at` are written at most this often. */
export const ACTIVITY_INTERVAL_MS = 60_000;

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

const expiryFor = (admin: boolean, createdAt: number, now: number): number => {
	const { idleMs, absoluteMs } = sessionLimits(admin);
	return admin ? createdAt + absoluteMs : Math.min(now + idleMs, createdAt + absoluteMs);
};

export type NewSession = {
	userId: number;
	admin: boolean;
	userAgent: string | null;
	now: number;
};

/**
 * Opens a session: a random 256-bit token goes to the cookie, only its SHA-256 goes to the
 * database. No client address is stored. Expired sessions are purged on the way.
 */
export function createSession(
	conn: Conn,
	input: NewSession
): { token: string; expiresAt: number; maxAgeSeconds: number } {
	const token = randomToken(32);
	const expiresAt = expiryFor(input.admin, input.now, input.now);
	conn.delete(session)
		.where(sql`${session.expiresAt} <= ${input.now}`)
		.run();
	conn.insert(session)
		.values({
			id: sha256Hex(token),
			userId: input.userId,
			createdAt: input.now,
			expiresAt,
			lastSeenAt: input.now,
			ipHash: null,
			userAgent: input.userAgent,
			adminActiveAt: input.admin ? input.now : null,
			adminVerifiedUntil: null
		})
		.run();
	return {
		token,
		expiresAt,
		maxAgeSeconds: Math.floor(sessionLimits(input.admin).absoluteMs / 1000)
	};
}

export type RotatedSession = {
	token: string;
	expiresAt: number;
	/** The cookie's lifetime: what is left of the absolute limit, never more. */
	maxAgeSeconds: number;
	adminVerifiedUntil: number | null;
};

/**
 * Swaps a session for a new one (new random token, new row) in the caller's transaction: the
 * old row is deleted, so a token that leaked before the swap (the step-up) is worth nothing.
 * Creation time, absolute expiry and user agent carry over, so rotating never extends a
 * session's life. `verifiedForMs` sets `adminVerifiedUntil` to `min(now + verifiedForMs,
 * expiry)`; without it the step-up state is dropped. `null` when `oldId` is not a live row.
 */
export function rotateSession(
	conn: Conn,
	oldId: string,
	now: number,
	options: { verifiedForMs?: number } = {}
): RotatedSession | null {
	const old = conn.select().from(session).where(eq(session.id, oldId)).get();
	if (!old || old.expiresAt <= now) return null;
	const token = randomToken(32);
	const adminVerifiedUntil =
		options.verifiedForMs === undefined
			? null
			: Math.min(now + options.verifiedForMs, old.expiresAt);
	conn.insert(session)
		.values({
			id: sha256Hex(token),
			userId: old.userId,
			createdAt: old.createdAt,
			expiresAt: old.expiresAt,
			lastSeenAt: now,
			ipHash: old.ipHash,
			userAgent: old.userAgent,
			adminActiveAt: old.adminActiveAt === null ? null : now,
			adminVerifiedUntil,
			sessionNetHash: old.sessionNetHash
		})
		.run();
	if (conn.delete(session).where(eq(session.id, oldId)).run().changes !== 1) {
		throw new Error('the session to rotate disappeared');
	}
	return {
		token,
		expiresAt: old.expiresAt,
		maxAgeSeconds: Math.max(1, Math.floor((old.expiresAt - now) / 1000)),
		adminVerifiedUntil
	};
}

export type ResolvedSession =
	{ status: 'valid'; session: AuthSession; user: AuthUser } | { status: 'invalid' };

/** What the request tells about the person: only a person's own action keeps a session alive. */
export type Activity = {
	/** A navigation or a state-changing request, not a background fetch such as a poll. */
	slide: boolean;
	/** The request is for `/admin/**`. */
	adminPath: boolean;
};

export const revokeSession = (conn: Conn, id: string): void => {
	conn.delete(session).where(eq(session.id, id)).run();
};

/** "Sign out everywhere": every session of the user, this one included. */
export const revokeAllSessions = (conn: Conn, userId: number): number =>
	conn.delete(session).where(eq(session.userId, userId)).run().changes;

/** Every session of the user except `keepId` (a password change keeps the browser that made it). */
export const revokeOtherSessions = (conn: Conn, userId: number, keepId: string): number =>
	conn
		.delete(session)
		.where(and(eq(session.userId, userId), sql`${session.id} <> ${keepId}`))
		.run().changes;

/** True when one of the user's identities carries a proven email address. */
export const hasVerifiedEmail = (conn: Conn, userId: number): boolean =>
	conn
		.select({ userId: identity.userId })
		.from(identity)
		.where(and(eq(identity.userId, userId), isNotNull(identity.emailVerifiedAt)))
		.limit(1)
		.get() !== undefined;

/**
 * Finds the session for a cookie token. Expired, over-age, idle or unknown sessions are
 * `invalid` (and the stored row is removed). A disabled user is signed out and all their
 * sessions are revoked. A live player session slides (30 idle days, capped at 90 in all)
 * only on `activity.slide`, at most once a minute; polling never extends it. An admin session
 * is idle after 1 h without an `/admin/**` request (`activity.adminPath`) and ends 8 h after
 * sign-in whatever happens.
 */
export function resolveSession(
	conn: Conn,
	token: string,
	admins: ReadonlySet<number>,
	now: number,
	activity: Activity
): ResolvedSession {
	if (!TOKEN_SHAPE.test(token)) return { status: 'invalid' };
	const id = sha256Hex(token);
	const row = conn
		.select({
			session,
			user: { id: user.id, displayName: user.displayName, disabled: user.disabled },
			verified: sql<number>`exists (select 1 from ${identity} where ${identity.userId} = ${user.id} and ${identity.emailVerifiedAt} is not null)`
		})
		.from(session)
		.innerJoin(user, eq(user.id, session.userId))
		.where(eq(session.id, id))
		.get();
	if (!row) return { status: 'invalid' };

	if (row.user.disabled) {
		revokeAllSessions(conn, row.user.id);
		return { status: 'invalid' };
	}
	const authUser = buildAuthUser(row.user, row.verified === 1, admins);
	const admin = authUser.roles.includes('admin');
	const { idleMs, absoluteMs } = sessionLimits(admin);
	const { createdAt, expiresAt, lastSeenAt, adminActiveAt } = row.session;
	const liveUntil = admin
		? Math.min(expiresAt, createdAt + absoluteMs, (adminActiveAt ?? createdAt) + idleMs)
		: Math.min(expiresAt, lastSeenAt + idleMs, createdAt + absoluteMs);
	if (now >= liveUntil) {
		revokeSession(conn, id);
		return { status: 'invalid' };
	}

	const set: Partial<typeof session.$inferInsert> = {};
	if (activity.slide && now - lastSeenAt >= ACTIVITY_INTERVAL_MS) {
		set.lastSeenAt = now;
		if (!admin) set.expiresAt = expiryFor(false, createdAt, now);
	}
	if (admin && activity.adminPath && now - (adminActiveAt ?? 0) >= ACTIVITY_INTERVAL_MS) {
		set.adminActiveAt = now;
	}
	if (Object.keys(set).length > 0) conn.update(session).set(set).where(eq(session.id, id)).run();

	return {
		status: 'valid',
		session: {
			id,
			userId: row.user.id,
			createdAt,
			expiresAt: set.expiresAt ?? expiresAt,
			adminVerifiedUntil: row.session.adminVerifiedUntil
		},
		user: authUser
	};
}
