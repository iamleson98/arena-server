import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { auditAdminAuth } from '../../../src/lib/server/auth/stepup/audit.ts';
import { base32Decode } from '../../../src/lib/server/auth/stepup/base32.ts';
import { hotp } from '../../../src/lib/server/auth/stepup/totp.ts';
import { openDatabase, type Db } from '../../../src/lib/server/db/connection.ts';
import { userActor } from '../../../src/lib/server/db/ids.ts';

/** The database of the shared e2e server (playwright.config.ts) and the demo seed's secrets. */
export const MAIN_DB = './data/e2e.db';
const COOKIES = 'data/demo-cookies.json';
/** The demo admin's user id (the seed inserts it first; `ADMIN_USER_IDS=1`). */
export const ADMIN = 1;

type DemoFile = {
	cookies: Record<string, { name: string; value: string }>;
	adminTotpBase32: string;
};
export const demo = (): DemoFile => JSON.parse(readFileSync(COOKIES, 'utf8')) as DemoFile;

/** The code the demo admin's authenticator shows (`steps` ahead of now). */
export function adminCode(steps = 0): string {
	const secret = base32Decode(demo().adminTotpBase32);
	if (!secret) throw new Error('bad demo TOTP secret');
	return hotp(secret, Math.floor(Date.now() / 30_000) + steps);
}

function withDb<T>(file: string, run: (db: Db) => T): T {
	const db = openDatabase(file);
	try {
		return run(db);
	} finally {
		db.$client.close();
	}
}

/**
 * A new admin session straight into the database (the way the demo seed does it), so a test owns
 * its session: a lockout or a rotation cannot take someone else's away. `verifiedUntil` of `null`
 * is "never stepped up"; a past time is "step-up expired".
 */
export function adminSession(file: string, verifiedUntil: number | null): string {
	const token = randomBytes(32).toString('base64url');
	const now = Date.now();
	withDb(file, (db) =>
		db.$client
			.prepare(
				`insert into session (id, user_id, created_at, expires_at, last_seen_at, user_agent, admin_active_at, admin_verified_until)
				 values (?, ?, ?, ?, ?, 'e2e', ?, ?)`
			)
			.run(
				createHash('sha256').update(token).digest('hex'),
				ADMIN,
				now,
				now + 7 * 3_600_000,
				now,
				now,
				verifiedUntil
			)
	);
	return token;
}

/**
 * Back to a clean second factor for the demo admin: no failures, no lock, no spent step, and an
 * `admin.reset` audit row, which is what makes the lockout counter start over (as `portal admin
 * reset` does). Call it before and after a test that submits codes.
 */
export function resetSecondFactor(file: string): void {
	withDb(file, (db) => {
		db.$client
			.prepare(
				'update admin_totp set last_step = 0, failed_count = 0, locked_until = null where user_id = ?'
			)
			.run(ADMIN);
		auditAdminAuth(db, {
			at: Date.now(),
			actor: 'e2e',
			action: 'admin.reset',
			target: userActor(ADMIN)
		});
	});
}
