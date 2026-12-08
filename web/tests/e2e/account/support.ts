import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import AxeBuilder from '@axe-core/playwright';
import { expect, test as base, type Page } from '@playwright/test';

// The server under test keeps its database in a file the specs may write to: they create their own
// players (and sessions with known tokens) so that no spec depends on another one's state.
const DB_FILE = process.env.E2E_DB ?? './data/e2e.db';
const SHOTS = path.resolve('tests/e2e/screenshots-account');

export const DAY = 86_400_000;

function withDb<T>(run: (db: Database.Database) => T): T {
	const db = new Database(DB_FILE);
	db.pragma('busy_timeout = 5000');
	try {
		return run(db);
	} finally {
		db.close();
	}
}

export interface TestPlayer {
	id: number;
	name: string;
	token: string;
}

/** A signed-up account with a session; `disabled` closes it. Re-running with a name reuses it. */
export function createPlayer(name: string, over: { disabled?: boolean } = {}): TestPlayer {
	const now = Date.now();
	const token = randomBytes(32).toString('base64url');
	const id = withDb((db) => {
		db.prepare(
			`INSERT OR IGNORE INTO user
			 (display_name, name_key, birth_date, rules_accepted_at, disabled, created_at)
			 VALUES (?, ?, ?, ?, 0, ?)`
		).run(name, name.toLowerCase(), '2000-01-01', now - DAY, now - DAY);
		const row = db
			.prepare('SELECT id FROM user WHERE name_key = ?')
			.get(name.toLowerCase()) as {
			id: number;
		};
		db.prepare('UPDATE user SET disabled = ? WHERE id = ?').run(over.disabled ? 1 : 0, row.id);
		db.prepare(
			`INSERT INTO session (id, user_id, created_at, expires_at, last_seen_at)
			 VALUES (?, ?, ?, ?, ?)`
		).run(createHash('sha256').update(token).digest('hex'), row.id, now, now + 30 * DAY, now);
		return row.id;
	});
	return { id, name, token };
}

export async function signIn(page: Page, player: TestPlayer): Promise<void> {
	await page.context().addCookies([
		{
			name: 'dev-session',
			value: player.token,
			url: new URL(page.url() === 'about:blank' ? 'http://127.0.0.1:4173' : page.url()).origin
		}
	]);
}

/** A screenshot once the step cross-fade and the tick animations have settled. */
export async function shot(page: Page, name: string, project: string): Promise<void> {
	await page.waitForTimeout(600);
	await page.screenshot({ path: path.join(SHOTS, `${project}-${name}.png`) });
}

/** Every spec fails on a console error, a page error or a failed same-origin request. */
export const test = base.extend<{ problems: string[] }>({
	problems: [
		async ({ page }, use) => {
			const problems: string[] = [];
			const failed: string[] = [];
			// the browser's own "Failed to load resource" line carries no address: keep the requests
			page.on('response', (response) => {
				if (response.status() >= 400) {
					failed.push(
						`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`
					);
				}
			});
			page.on('console', (message) => {
				if (message.type() === 'error')
					problems.push(`console: ${message.text()} [${failed.join(', ')}]`);
			});
			page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
			await use(problems);
			expect(problems).toEqual([]);
		},
		{ auto: true }
	]
});
export { expect };

/** The player is in the season with this status (`removed`, `dq`, ...), as the mirror would say. */
export function setParticipation(id: number, status: string): void {
	withDb((db) => {
		const row = db
			.prepare(`SELECT id FROM season WHERE status IN ('live','scheduled') LIMIT 1`)
			.get() as { id: string };
		const now = Date.now();
		db.prepare(
			`INSERT OR REPLACE INTO season_participant (season_id, user_id, joined_at, status)
			 VALUES (?, ?, ?, ?)`
		).run(row.id, id, now - DAY, status);
	});
}

const setTheme = (page: Page, theme: 'dark' | 'light'): Promise<void> =>
	page.evaluate((value) => {
		const root = document.documentElement;
		root.setAttribute('data-theme', value);
		root.classList.toggle('dark', value === 'dark');
	}, theme);

/**
 * axe (WCAG 2.x A and AA) in the dark and the light theme: no serious or critical violation.
 * `scope` limits the scan to one element (the open sheet).
 */
export async function scanBothThemes(page: Page, scope?: string): Promise<void> {
	for (const theme of ['dark', 'light'] as const) {
		await setTheme(page, theme);
		await page.waitForTimeout(350); // the theme cross-fade
		// a row that is still fading in has a blended colour: scan once the finite animations ended
		await page.waitForFunction(() =>
			document
				.getAnimations()
				.every(
					(a) =>
						a.playState === 'finished' ||
						a.effect?.getComputedTiming().iterations === Infinity
				)
		);
		let builder = new AxeBuilder({ page }).withTags([
			'wcag2a',
			'wcag2aa',
			'wcag21a',
			'wcag21aa'
		]);
		// the top bar belongs to the site shell, not to the account views
		builder = scope ? builder.include(scope) : builder.exclude('header');
		const { violations } = await builder.analyze();
		const serious = violations
			.filter((v) => v.impact === 'serious' || v.impact === 'critical')
			.map(
				(v) =>
					`${theme}: ${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`
			);
		expect(serious).toEqual([]);
	}
	await setTheme(page, 'dark');
}

/** Touch targets of the buttons in a scope are at least 44 px tall. */
export async function checkTargets(page: Page, scope: string): Promise<void> {
	for (const button of await page.locator(`${scope} button:visible`).all()) {
		const box = await button.boundingBox();
		if (box) expect(box.height, await button.innerText()).toBeGreaterThanOrEqual(43.5);
	}
}
