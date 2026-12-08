import type { Db } from '../../src/lib/server/db/connection.ts';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { sealTotpSecret } from '../../src/lib/server/auth/stepup/secret-box.ts';
import { hotp, stepAt } from '../../src/lib/server/auth/stepup/totp.ts';
import { adminTotp, auditLog, session, user } from '../../src/lib/server/db/schema.ts';

export const T0 = 1_800_000_000_000;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const KEY = Buffer.alloc(32, 7);
/** The RFC 6238 test secret (ASCII "12345678901234567890"). */
export const SECRET = Buffer.from('12345678901234567890');
/** ADMIN_STEPUP_MINUTES default and ceiling. */
export const STEP_UP_MS = 5 * MINUTE;

/** The 6-digit code the authenticator shows at `now`. */
export const codeAt = (now: number, secret: Buffer = SECRET): string => hotp(secret, stepAt(now));

/** A user with a stored (sealed) TOTP, as if enrolled at `now`. */
export function enrolAdmin(db: Db, userId = 1, now = T0, secret: Buffer = SECRET): void {
	const displayName = `admin${userId}`;
	db.insert(user)
		.values({
			id: userId,
			displayName,
			nameKey: displayName,
			birthDate: '2000-01-01',
			rulesAcceptedAt: 1,
			createdAt: 1
		})
		.onConflictDoNothing()
		.run();
	db.insert(adminTotp)
		.values({
			userId,
			secretEnc: sealTotpSecret(secret, KEY, userId),
			lastStep: 0,
			failedCount: 0,
			lockedUntil: null,
			enrolledAt: now
		})
		.onConflictDoNothing()
		.run();
}

/** An admin session (8 h absolute, 1 h idle) and its stored id. */
export function adminSession(db: Db, userId = 1, now = T0) {
	const { token } = createSession(db, { userId, admin: true, userAgent: 'ua', now });
	return { token, id: sha256Hex(token) };
}

export const sessionRow = (db: Db, id: string) =>
	db
		.select()
		.from(session)
		.all()
		.find((row) => row.id === id);

export const auditActions = (db: Db): string[] =>
	db
		.select({ action: auditLog.action })
		.from(auditLog)
		.orderBy(auditLog.seq)
		.all()
		.map((row) => row.action);

export const auditRows = (db: Db) => db.select().from(auditLog).orderBy(auditLog.seq).all();
