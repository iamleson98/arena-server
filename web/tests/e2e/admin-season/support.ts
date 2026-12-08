import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { MAIN_DB, adminSession } from '../admin-stepup/helpers.ts';
import { collectErrors, withDb } from '../public/helpers.ts';

export { MAIN_DB, collectErrors, withDb };

export const BASE = 'http://127.0.0.1:4173';
export const SHOTS = path.resolve('tests/e2e/screenshots-admin-season');
mkdirSync(SHOTS, { recursive: true });

export const LIVE = 'season-2';
export const FINAL = 'season-1';

/** A new admin session of its own; `verifiedUntil` null is "never stepped up", a past time "expired". */
export async function signIn(
	context: BrowserContext,
	verifiedUntil: number | null
): Promise<string> {
	const token = adminSession(MAIN_DB, verifiedUntil);
	await context.addCookies([{ name: 'dev-session', value: token, url: BASE }]);
	return token;
}

export const fresh = (): number => Date.now() + 4 * 60_000;

/** Gives a session a fresh step-up straight in the database (what a correct code does, without spending one). */
export function stepUpNow(token: string): void {
	const id = createHash('sha256').update(token).digest('hex');
	withDb((db) =>
		db
			.prepare('update session set admin_verified_until = ? where id = ?')
			.run(Date.now() + 4 * 60_000, id)
	);
}

/** Zero serious or critical accessibility violations. */
export async function expectAccessible(page: Page): Promise<void> {
	const { violations } = await new AxeBuilder({ page }).analyze();
	const bad = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
	expect(
		bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
		'serious or critical axe violations'
	).toEqual([]);
}

/** A page never scrolls sideways: the console is usable at 375 px. */
export async function noHorizontalScroll(page: Page): Promise<void> {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(overflow).toBeLessThanOrEqual(0);
}

export const shot = (page: Page, name: string): Promise<Buffer> =>
	page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
