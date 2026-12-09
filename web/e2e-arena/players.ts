import { createHash, randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { test, type BrowserContext } from '@playwright/test';
import { ARENA_E2E_DB } from '../playwright.arena.config.ts';
import { nameKey, normaliseName } from '../src/lib/server/auth/names.ts';

const DAY = 86_400_000;

export type Player = { id: number; name: string; token: string };

/**
 * A signed-up adult player with a verified email, the rules in force accepted (when any are
 * published) and a live session, written straight to the portal database the dev server reads
 * (as sign-up and sign-in would leave them). Ids are picked by the spec: a reused arena server
 * remembers earlier games of a user.
 */
export function createPlayer(id: number, name: string): Player {
	const now = Date.now();
	const token = randomBytes(32).toString('base64url');
	const email = `${name.toLowerCase()}@e2e.test`;
	const db = new Database(ARENA_E2E_DB);
	db.pragma('busy_timeout = 5000');
	try {
		db.transaction(() => {
			db.prepare(
				`INSERT INTO user
				 (id, display_name, name_key, birth_date, rules_version, rules_accepted_at, created_at)
				 VALUES (?, ?, ?, '2000-01-01',
				   (SELECT version FROM rules_version WHERE effective_at <= ?
				    ORDER BY effective_at DESC LIMIT 1), ?, ?)`
			).run(id, name, nameKey(normaliseName(name)), now, now, now);
			db.prepare(
				`INSERT INTO identity (provider, subject, user_id, email, email_verified_at, created_at)
				 VALUES ('password', ?, ?, ?, ?, ?)`
			).run(email, id, email, now, now);
			db.prepare(
				`INSERT INTO session (id, user_id, created_at, expires_at, last_seen_at)
				 VALUES (?, ?, ?, ?, ?)`
			).run(createHash('sha256').update(token).digest('hex'), id, now, now + DAY, now);
		})();
	} finally {
		db.close();
	}
	return { id, name, token };
}

/** Signs the browser context in as `player` (the dev server's non-Secure session cookie). */
export async function signIn(context: BrowserContext, player: Player): Promise<void> {
	const url = test.info().project.use.baseURL;
	if (!url) throw new Error('the arena e2e config sets baseURL');
	await context.addCookies([{ name: 'dev-session', value: player.token, url }]);
}
