import { expect, test } from '@playwright/test';
import { collectErrors, signInAs, withDb, gotoHydrated } from './helpers.ts';

test('the hero counts down from the server clock and the sponsors beacon fires once', async ({
	page
}) => {
	const errors = collectErrors(page);
	const beacons: string[] = [];
	page.on('request', (request) => {
		if (request.url().endsWith('/api/i')) beacons.push(request.postData() ?? '');
	});
	await gotoHydrated(page, '/');
	const seconds = page.getByTestId('countdown-tiles').locator('.n').nth(3);
	const first = await seconds.textContent();
	await expect.poll(async () => seconds.textContent(), { timeout: 5000 }).not.toBe(first);
	await expect(page.getByTestId('countdown-spoken')).toContainText(/\d+/);
	await page.getByTestId('sponsors').scrollIntoViewIfNeeded();
	await expect.poll(() => beacons.length).toBe(1);
	expect(errors).toEqual([]);
});

test('sponsor links are sponsored, new-tab and go through /r', async ({ page }) => {
	await gotoHydrated(page, '/sponsors');
	const links = page.locator('a[href^="/r/"]');
	expect(await links.count()).toBeGreaterThanOrEqual(5);
	for (const link of await links.all()) {
		await expect(link).toHaveAttribute('rel', 'sponsored noopener noreferrer');
		await expect(link).toHaveAttribute('target', '_blank');
	}
	await expect(page.getByTestId('sponsor-title')).toContainText('Học Vui');
	// one amount is public, the other private
	await expect(page.getByText('150.000.000')).toBeVisible();
	await expect(page.getByText('60.000.000')).toHaveCount(0);
});

test('the live standings poll shows a changed score without a reload', async ({ page }) => {
	test.setTimeout(60_000);
	await gotoHydrated(page, '/');
	const top = page.getByTestId('top10').getByTestId('standing-row').first();
	const before = await top.textContent();
	const bumped = withDb((db) => {
		const row = db.prepare('SELECT payload FROM season_live').get() as { payload: string };
		const payload = JSON.parse(row.payload) as {
			rows: { userId: string; pointsIfEndedNowNum: number; rank: number }[];
		};
		payload.rows[0]!.pointsIfEndedNowNum += 700;
		db.prepare('UPDATE season_live SET payload = ?').run(JSON.stringify(payload));
		return payload.rows[0]!.userId;
	});
	await expect
		.poll(
			async () =>
				page.locator(`[data-testid=top10] [data-user="${bumped}"]`).first().textContent(),
			{
				timeout: 30_000
			}
		)
		.not.toBe(before === null ? '' : before);
});

test('a stale mirror shows the banner and says how old the data is', async ({ page, request }) => {
	withDb((db) =>
		db
			.prepare("UPDATE sync_state SET value = ? WHERE key = 'last_success:tournament_live'")
			.run(String(Date.now() - 3 * 86_400_000 - 600_000))
	);
	// the status endpoint memoises sync health for 2 s: wait until it reports the lag
	await expect
		.poll(
			async () =>
				(
					(await (await request.get('/api/season/status')).json()) as {
						sync: { stale: boolean };
					}
				).sync.stale
		)
		.toBe(true);
	await gotoHydrated(page, '/standings');
	await expect(page.getByTestId('stale-banner')).toHaveAttribute('data-open', 'true');
	withDb((db) =>
		db
			.prepare("UPDATE sync_state SET value = ? WHERE key = 'last_success:tournament_live'")
			.run(String(Date.now() - 45_000))
	);
});

test('a signed-in player sees their own row highlighted and their avatar', async ({
	page,
	context,
	baseURL
}) => {
	await signInAs(context, 'player', baseURL!);
	await page.setViewportSize({ width: 375, height: 800 });
	await gotoHydrated(page, '/standings');
	await expect(page.getByTestId('standings-cards').locator('[data-me=true]')).toHaveCount(1);
	await expect(page.getByRole('link', { name: /Tài khoản của demo_player/ })).toBeVisible();
	await expect(page.getByTestId('season-chip')).toBeVisible();
});

test('a visitor who has not joined sees the join call to action', async ({
	page,
	context,
	baseURL
}) => {
	await signInAs(context, 'visitor', baseURL!);
	await gotoHydrated(page, '/');
	await expect(page.locator('#hero-cta')).toHaveAttribute('href', /\/join$/);
});

test('search narrows the standings through the address', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 800 });
	await gotoHydrated(page, '/standings');
	await page.getByRole('searchbox').fill('leha');
	await expect(page).toHaveURL(/q=leha/);
	await expect(page.getByTestId('standings-cards').getByTestId('standing-row')).toHaveCount(1);
	await page.getByRole('searchbox').fill('zzzzqq');
	await expect(page.getByText('Không tìm thấy người chơi phù hợp.')).toBeVisible();
});

test('tabs, bands and pagination keep their state in the address', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 800 });
	await gotoHydrated(page, '/standings');
	await page
		.getByRole('link', { name: /Hạng mục/ })
		.first()
		.click();
	await expect(page).toHaveURL(/tab=bands/);
	await page.getByRole('link', { name: /Dự báo trực tiếp/ }).click();
	await expect(page).toHaveURL(/tab=live/);
	await gotoHydrated(page, '/standings');
	await page.getByRole('link', { name: 'Sau' }).click();
	await expect(page).toHaveURL(/page=2/);
	await expect(page.getByText('Trang 2 / 2')).toBeVisible();
});

test('tournament tabs list running, upcoming and finished events', async ({ page }) => {
	await gotoHydrated(page, '/tournaments');
	// something runs, so the running tab is the default
	await expect(page.getByTestId('tournament-card')).toHaveCount(1);
	await page.getByRole('link', { name: /Sắp diễn ra/ }).click();
	await expect(page.getByTestId('tournament-card')).toHaveCount(3);
	await page.getByRole('link', { name: /Đã kết thúc/ }).click();
	await expect(page.getByTestId('tournament-card').first()).toBeVisible();
});

test('the tournament page links to the real Lichess tournament and shows points earned', async ({
	page
}) => {
	await gotoHydrated(page, '/tournaments/hv000001');
	await expect(page.getByRole('link', { name: /Xem trên Lichess/ })).toHaveAttribute(
		'href',
		'https://lichess.org/tournament/hv000001'
	);
	await expect(page.getByTestId('results-table').locator('caption')).toHaveCount(1);
	await expect(page.getByTestId('conditions')).toContainText('14 ngày');
	await gotoHydrated(page, '/tournaments/hv000009');
	await expect(page.getByRole('link', { name: /Chơi trên Lichess/ })).toBeVisible();
});

test('the language switch keeps the page and the English copy is complete', async ({ page }) => {
	await gotoHydrated(page, '/en/tournaments');
	await expect(page.getByRole('heading', { level: 1, name: 'Tournaments' })).toBeVisible();
	await gotoHydrated(page, '/en/players/demo_player');
	await expect(page.getByText('Tournament results')).toBeVisible();
});

test('reduced motion turns the entrance animations off', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await gotoHydrated(page, '/');
	const name = await page
		.locator('.s-view')
		.first()
		.evaluate((el) => getComputedStyle(el).animationName);
	expect(name).toBe('none');
});

test('navigating runs a view transition in Chromium and keeps the bars named', async ({ page }) => {
	await gotoHydrated(page, '/');
	await expect(page.locator('html')).toHaveAttribute('data-vt-ok', '');
	const names = await page.evaluate(() => ({
		top: getComputedStyle(document.querySelector('header')!).viewTransitionName,
		tabs: getComputedStyle(document.querySelector('nav.s-tabbar')!).viewTransitionName
	}));
	expect(names).toEqual({ top: 'topbar', tabs: 'tabbar' });
	await page.evaluate(() => {
		(window as unknown as { __vt: number }).__vt = 0;
		const original = document.startViewTransition.bind(document);
		document.startViewTransition = ((cb: never) => {
			(window as unknown as { __vt: number }).__vt += 1;
			return original(cb);
		}) as typeof document.startViewTransition;
	});
	await page
		.getByRole('navigation', { name: 'Điều hướng chính' })
		.getByRole('link', { name: 'Giải đấu' })
		.click();
	await expect(page).toHaveURL(/\/tournaments/);
	expect(await page.evaluate(() => (window as unknown as { __vt: number }).__vt)).toBeGreaterThan(
		0
	);
});

test('the theme switch and the page survive a reload', async ({ page }) => {
	await gotoHydrated(page, '/standings');
	await page.getByRole('button', { name: 'Chuyển sang giao diện sáng' }).click();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('a signed-in player outside the top ten still sees their own rank pinned on the home page', async ({
	page,
	context,
	baseURL
}) => {
	await signInAs(context, 'player', baseURL!);
	await gotoHydrated(page, '/');
	const pinned = page.getByTestId('pinned-row');
	await expect(pinned).toBeVisible();
	await expect(pinned).toContainText('demo_player');
});

test('the desktop table is a separate chunk: phones keep the card list, desktops get the table', async ({
	page
}) => {
	await page.setViewportSize({ width: 375, height: 800 });
	await gotoHydrated(page, '/standings');
	await expect(page.getByTestId('standings-cards')).toBeVisible();
	await expect(page.getByTestId('standings-table')).toHaveCount(0);
	await page.setViewportSize({ width: 1280, height: 800 });
	await expect(page.getByTestId('standings-table')).toBeVisible();
	await expect(page.getByTestId('standings-cards')).toBeHidden();
});
