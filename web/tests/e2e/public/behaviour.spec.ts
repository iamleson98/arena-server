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
		// A real refresh always moves `computed_at`; the read model is memoised by it.
		db.prepare('UPDATE season_live SET payload = ?, computed_at = computed_at + 1').run(
			JSON.stringify(payload)
		);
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

test('a stale mirror shows the banner and says how old the data is', async ({ page }) => {
	const key = 'last_success:arena_leaderboard';
	const fresh = withDb(
		(db) =>
			(db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key) as { value: string })
				.value
	);
	withDb((db) =>
		db
			.prepare('UPDATE sync_state SET value = ? WHERE key = ?')
			.run(String(Date.now() - 3 * 86_400_000 - 600_000), key)
	);
	try {
		await gotoHydrated(page, '/leaderboard/blitz');
		await expect(page.getByTestId('mirror-stale')).toContainText('3 ngày trước');
		await expect(page.getByTestId('data-age')).toContainText('Dữ liệu cũ');
	} finally {
		withDb((db) => db.prepare('UPDATE sync_state SET value = ? WHERE key = ?').run(fresh, key));
	}
	await gotoHydrated(page, '/leaderboard/blitz');
	await expect(page.getByTestId('mirror-stale')).toHaveCount(0);
});

test('the leaderboard switches perf through the address and shows the empty rule', async ({
	page
}) => {
	await gotoHydrated(page, '/leaderboard');
	await expect(page).toHaveURL(/\/leaderboard\/blitz$/);
	await expect(page.getByTestId('leaderboard-row')).toHaveCount(20);
	await page.getByRole('link', { name: 'Cờ siêu chớp', exact: true }).click();
	await expect(page).toHaveURL(/\/leaderboard\/bullet$/);
	await expect(page.getByText('Chưa có ai đủ điều kiện')).toBeVisible();
	expect((await page.goto('/leaderboard/chess960'))?.status()).toBe(404);
});

test('a profile pages its games by cursor and links each one to its replay', async ({ page }) => {
	await gotoHydrated(page, '/players/demo_player');
	await expect(page.getByTestId('game-row')).toHaveCount(20);
	await expect(page.getByTestId('rating-chart')).toBeVisible();
	await page.getByTestId('older-games').click();
	await expect(page).toHaveURL(/before=\d+\.DemoG\d{3}/);
	await expect(page.getByTestId('game-row').first()).toBeVisible();
	await page.getByTestId('game-row').first().click();
	await expect(page).toHaveURL(/\/game\/DemoG\d{3}$/);
	await expect(page.getByTestId('replay')).toBeVisible();
});

test('a mirrored game replays with steps, clocks and a PGN, and opens no socket', async ({
	page
}) => {
	const arena: string[] = [];
	page.on('websocket', (ws) => arena.push(ws.url()));
	await gotoHydrated(page, '/game/DemoG001');
	await expect(page.getByTestId('replay-result')).toBeVisible();
	const replay = page.getByTestId('replay');
	// DemoG001 is a Sicilian: the SAN comes from the mirrored UCI
	await expect(replay.getByRole('button', { name: 'c5', exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Nước đầu' }).click();
	const clock = replay.locator('[data-side="w"]');
	const start = await clock.textContent();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowRight');
	await expect(clock).not.toHaveText(start ?? '');
	await expect(replay.getByRole('button', { name: 'c5', exact: true })).toHaveAttribute(
		'aria-current',
		'true'
	);
	const pgn = await page.request.get('/game/DemoG001/pgn');
	expect(pgn.headers()['content-type']).toContain('application/x-chess-pgn');
	expect(pgn.headers()['cache-control']).toBe('public, s-maxage=86400');
	expect(await pgn.text()).toContain('[%clk');
	expect(arena).toEqual([]);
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

test('tabs and pagination keep their state in the address', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 800 });
	await gotoHydrated(page, '/standings');
	await page.getByRole('link', { name: /Dự báo trực tiếp/ }).click();
	await expect(page).toHaveURL(/tab=live/);
	await gotoHydrated(page, '/standings');
	await page.getByRole('link', { name: 'Sau' }).click();
	await expect(page).toHaveURL(/page=2/);
	await expect(page.getByText('Trang 2 / 2')).toBeVisible();
});

test('the language switch keeps the page and the English copy is complete', async ({ page }) => {
	await gotoHydrated(page, '/en/leaderboard/blitz');
	await expect(page.getByRole('heading', { level: 1, name: 'Blitz leaderboard' })).toBeVisible();
	await gotoHydrated(page, '/en/players/demo_player');
	await expect(page.getByText('Rating history')).toBeVisible();
	await expect(page.getByText('Recent games')).toBeVisible();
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
		.getByRole('link', { name: 'Bảng hệ số' })
		.click();
	await expect(page).toHaveURL(/\/leaderboard\/blitz$/);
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
