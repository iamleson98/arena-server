import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { expect, type BrowserContext, type Page } from '@playwright/test';

export const DB_PATH = './data/e2e.db';

interface Cookies {
	cookies: Record<string, { name: string; value: string }>;
	users: Record<string, string>;
}

export const demoCookies = (): Cookies =>
	JSON.parse(readFileSync('data/demo-cookies.json', 'utf8')) as Cookies;

/** Signs the context in as one of the seeded demo users (`player`, `visitor`, `admin`). */
export async function signInAs(
	context: BrowserContext,
	who: 'player' | 'visitor' | 'admin',
	baseURL: string
): Promise<void> {
	const cookie = demoCookies().cookies[who]!;
	await context.addCookies([{ name: cookie.name, value: cookie.value, url: baseURL }]);
}

/** Console errors and uncaught exceptions of a page, to assert on at the end of a test. */
export function collectErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	page.on('pageerror', (error) => errors.push(error.message));
	return errors;
}

export const noHorizontalScroll = async (page: Page): Promise<void> => {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(overflow).toBeLessThanOrEqual(0);
};

/** Writes to the demo database the server reads (WAL: the server sees it at once). */
export function withDb<T>(run: (db: Database.Database) => T): T {
	const db = new Database(DB_PATH);
	db.pragma('busy_timeout = 5000');
	try {
		return run(db);
	} finally {
		db.close();
	}
}

/** Navigates and waits until the app has hydrated, so handlers exist before the test interacts. */
export async function gotoHydrated(page: Page, path: string): Promise<void> {
	await page.goto(path);
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
}
