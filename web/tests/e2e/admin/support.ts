import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import sharp from 'sharp';
import { MAIN_DB, adminSession } from '../admin-stepup/helpers.ts';
import { collectErrors, withDb } from '../public/helpers.ts';

export { MAIN_DB, collectErrors, withDb };

export const BASE = 'http://127.0.0.1:4173';
export const SHOTS = path.resolve('tests/e2e/screenshots-admin');
mkdirSync(SHOTS, { recursive: true });

/** A new admin session of its own; `verifiedUntil` null is "never stepped up", a past time "expired". */
export async function signIn(
	context: BrowserContext,
	verifiedUntil: number | null
): Promise<string> {
	const token = adminSession(MAIN_DB, verifiedUntil);
	await context.addCookies([{ name: 'dev-session', value: token, url: BASE }]);
	return token;
}

/**
 * Gives a session a fresh step-up straight in the database: what a correct authenticator code does,
 * without spending one. The authenticator itself is the step-up spec's business (one admin account,
 * one code per 30 seconds: specs that typed codes in parallel would refuse each other's).
 */
export function stepUpNow(token: string): void {
	const id = createHash('sha256').update(token).digest('hex');
	withDb((db) =>
		db
			.prepare('update session set admin_verified_until = ? where id = ?')
			.run(Date.now() + 4 * 60_000, id)
	);
}

export const fresh = (): number => Date.now() + 4 * 60_000;

/** A PNG of a solid colour, generated here: no fixture file. */
export const logoPng = (width = 640, height = 320): Promise<Buffer> =>
	sharp({ create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } } })
		.png()
		.toBuffer();

/** Zero serious or critical accessibility violations. */
export async function expectAccessible(page: Page): Promise<void> {
	const { violations } = await new AxeBuilder({ page }).analyze();
	const bad = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
	expect(
		bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
		'serious or critical axe violations'
	).toEqual([]);
}

export const shot = (page: Page, name: string): Promise<Buffer> =>
	page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });

/** Inserts a sponsor straight into the database the server reads (a spec owns its rows). */
export function insertSponsor(name: string, over: Partial<Record<string, unknown>> = {}): string {
	const id =
		`01E2E${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 8).toUpperCase()}`
			.padEnd(26, '0')
			.slice(0, 26);
	const now = Date.now();
	withDb((db) =>
		db
			.prepare(
				`insert into sponsor (id, name, tier, blurb_vi, blurb_en, link_url, amount, currency, show_amount, active, sort_order, created_at, updated_at)
				 values (@id, @name, @tier, '', '', @link, @amount, 'VND', 0, 1, 999, @now, @now)`
			)
			.run({
				id,
				name,
				tier: 'silver',
				link: 'https://e2e-seed.example.com',
				amount: null,
				now,
				...over
			})
	);
	return id;
}
