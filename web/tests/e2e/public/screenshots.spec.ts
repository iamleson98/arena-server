import { mkdirSync } from 'node:fs';
import { test } from '@playwright/test';

// Not a test: `SCREENSHOTS=1 bun run test:e2e -- tests/e2e/public/screenshots.spec.ts` writes full-page
// screenshots of every public page (375, 768 and 1280 wide, dark and light) for visual review.
const DIR = 'tests/e2e/screenshots-public';
const PAGES = [
	['home', '/'],
	['standings', '/standings'],
	['standings-live', '/standings?tab=live'],
	['tournaments', '/tournaments'],
	['tournament', '/tournaments/hv000009'],
	['tournament-finished', '/tournaments/hv000001'],
	['player', '/players/demo_player'],
	['sponsors', '/sponsors'],
	['home-en', '/en']
] as const;
const WIDTHS = [375, 768, 1280] as const;

test.skip(!process.env.SCREENSHOTS, 'screenshots are taken on request only');
test.describe.configure({ mode: 'serial' });

for (const theme of ['dark', 'light'] as const) {
	test(`screenshots ${theme}`, async ({ page }) => {
		test.setTimeout(180_000);
		mkdirSync(DIR, { recursive: true });
		await page.addInitScript((value) => {
			try {
				localStorage.setItem('arena-theme', value);
			} catch {
				// ignore
			}
		}, theme);
		for (const [name, path] of PAGES) {
			for (const width of WIDTHS) {
				await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
				await page.goto(path);
				await page.waitForLoadState('networkidle');
				await page.waitForTimeout(1800);
				await page.screenshot({
					path: `${DIR}/${name}-${width}-${theme}.png`,
					fullPage: true
				});
			}
		}
	});
}
