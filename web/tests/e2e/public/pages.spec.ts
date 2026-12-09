import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { collectErrors, noHorizontalScroll, gotoHydrated } from './helpers.ts';

const PAGES = [
	['home', '/'],
	['standings', '/standings'],
	['standings live', '/standings?tab=live'],
	['leaderboard', '/leaderboard/blitz'],
	['replay', '/game/DemoG001'],
	['player', '/players/demo_player'],
	['sponsors', '/sponsors'],
	['english home', '/en']
] as const;

for (const theme of ['dark', 'light'] as const) {
	test.describe(`${theme} theme`, () => {
		test.beforeEach(async ({ page }) => {
			await page.addInitScript((value) => localStorage.setItem('arena-theme', value), theme);
		});

		for (const [name, path] of PAGES) {
			for (const width of [375, 768, 1280]) {
				test(`${name} at ${width}px renders without console errors or overflow`, async ({
					page
				}) => {
					const errors = collectErrors(page);
					await page.setViewportSize({ width, height: 900 });
					await gotoHydrated(page, path);
					await expect(page.locator('h1').first()).toBeVisible();
					await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
					await noHorizontalScroll(page);
					expect(errors).toEqual([]);
				});
			}

			test(`${name} has no serious accessibility violations`, async ({ page }) => {
				await page.setViewportSize({ width: 1280, height: 900 });
				await gotoHydrated(page, path);
				if (path.startsWith('/standings')) {
					await expect(page.getByTestId('standings-table')).toBeVisible();
				}
				const results = await new AxeBuilder({ page }).analyze();
				const bad = results.violations.filter(
					(v) => v.impact === 'serious' || v.impact === 'critical'
				);
				expect(
					bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)
				).toEqual([]);
			});
		}
	});
}

test('no horizontal scroll at 320px', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 700 });
	for (const [, path] of PAGES) {
		await gotoHydrated(page, path);
		await noHorizontalScroll(page);
	}
});

test('unknown players and games are plain 404 pages, other spellings move', async ({
	page,
	request
}) => {
	const response = await page.goto('/players/nobody_here');
	expect(response?.status()).toBe(404);
	await expect(page.getByTestId('error-page')).toBeVisible();
	expect((await page.goto('/game/not-a-game'))?.status()).toBe(404);
	expect((await request.get('/game/DemoG999/pgn')).status()).toBe(404);
	// the visitor has no game and no trophy: no profile
	expect((await page.goto('/players/demo_visitor'))?.status()).toBe(404);
	// a profile is found by its display name whatever the case, then moves to the real spelling
	const moved = await request.get('/players/DEMO_Player', { maxRedirects: 0 });
	expect(moved.status()).toBe(301);
	expect(moved.headers()['location']).toBe('/players/demo_player');
	expect((await page.goto('/players/DEMO_Player'))?.status()).toBe(200);
	await expect(page).toHaveURL(/\/players\/demo_player$/);
});

test('pages carry unique SEO metadata, JSON-LD and hreflang', async ({ page, request }) => {
	await gotoHydrated(page, '/');
	await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', /\/$/);
	await expect(page.locator('link[rel=alternate][hreflang=en]')).toHaveAttribute('href', /\/en$/);
	const types = await page
		.locator('script[type="application/ld+json"]')
		.evaluateAll((nodes) => nodes.map((n) => JSON.parse(n.textContent ?? '{}')['@type']));
	expect(types).toEqual(expect.arrayContaining(['SportsEvent', 'BreadcrumbList']));
	const titles = new Set<string>();
	for (const path of ['/', '/standings', '/leaderboard/blitz', '/sponsors']) {
		await gotoHydrated(page, path);
		titles.add(await page.title());
	}
	expect(titles.size).toBe(4);
	const sitemap = await request.get('/sitemap.xml');
	expect(await sitemap.text()).toContain('/players/demo_player');
	expect(await (await request.get('/robots.txt')).text()).toContain('Sitemap:');
	expect((await request.get('/og-image.png')).status()).toBe(200);
});

test('every page that declares JSON-LD emits parseable, escaped documents', async ({ page }) => {
	for (const [, path] of PAGES) {
		await gotoHydrated(page, path);
		const raw = await page
			.locator('script[type="application/ld+json"]')
			.evaluateAll((nodes) => nodes.map((n) => n.textContent ?? ''));
		expect(raw.length, path).toBeGreaterThan(0);
		for (const text of raw) {
			expect(text, path).not.toMatch(/[<>]/);
			expect(JSON.parse(text)['@context'], path).toBe('https://schema.org');
		}
	}
});
