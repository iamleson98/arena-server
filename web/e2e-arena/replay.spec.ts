import { existsSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { ARENA_BINARY } from '../playwright.arena.config.ts';
import { createPlayer, signIn } from './players.ts';

test.skip(
	!existsSync(ARENA_BINARY),
	`arena binary not built (${ARENA_BINARY}): run \`cargo build --release -p arena-server\` at the repository root, or set ARENA_SERVER_DIR`
);

const GAME_URL = /\/game\/([0-9A-Za-z]{8})$/;

async function colourOf(page: Page): Promise<'w' | 'b'> {
	const first = await page
		.locator('[role="grid"] [data-square]')
		.first()
		.getAttribute('data-square');
	return first === 'a8' ? 'w' : 'b';
}

async function tapMove(page: Page, from: string, to: string): Promise<void> {
	await page.locator(`[data-square="${from}"]`).click();
	await page.locator(`[data-square="${to}"]`).click();
}

const moveList = (page: Page) => page.getByRole('region', { name: 'Các nước đi' });

test('a finished game is mirrored, replays from SQLite with no socket, and reaches the profile', async ({
	browser
}) => {
	const base = 1000 + Math.floor(Math.random() * 1_000_000);
	const alice = createPlayer(base, `E2E${base}`);
	const bob = createPlayer(base + 1, `E2E${base + 1}`);
	const [ctxA, ctxB, ctxViewer] = await Promise.all([
		browser.newContext(),
		browser.newContext(),
		browser.newContext()
	]);
	await signIn(ctxA, alice);
	await signIn(ctxB, bob);
	const a = await ctxA.newPage();
	const b = await ctxB.newPage();

	await a.goto('/play');
	await b.goto('/play');
	const tile = (page: Page) => page.getByRole('button', { name: 'Tìm đối thủ 5+3' });
	await tile(a).click();
	await expect(a.getByText('Đang tìm đối thủ 5+3…')).toBeVisible();
	await tile(b).click();
	await a.waitForURL(GAME_URL, { timeout: 20_000 });
	await b.waitForURL(GAME_URL, { timeout: 20_000 });
	const id = GAME_URL.exec(a.url())![1]!;
	const white = (await colourOf(a)) === 'w' ? a : b;
	const black = white === a ? b : a;

	// four plies, then white resigns
	for (const [page, from, to, san, other] of [
		[white, 'e2', 'e4', 'e4', black],
		[black, 'e7', 'e5', 'e5', white],
		[white, 'g1', 'f3', 'Nf3', black],
		[black, 'b8', 'c6', 'Nc6', white]
	] as const) {
		await tapMove(page, from, to);
		await expect(moveList(other).getByRole('button', { name: san, exact: true })).toBeVisible();
	}
	await white.getByRole('button', { name: 'Xin thua' }).click();
	await white.getByRole('button', { name: 'Bấm lần nữa để xin thua' }).click();
	await expect(white.getByText('Đen thắng · xin thua')).toBeVisible();
	const whiteName = white === a ? alice.name : bob.name;
	const blackName = white === a ? bob.name : alice.name;

	// an anonymous visitor: once the feed mirrored the game, the page replays it from the portal
	const viewer = await ctxViewer.newPage();
	const errors: string[] = [];
	viewer.on('pageerror', (e) => errors.push(e.message));
	await expect(async () => {
		await viewer.goto(`/game/${id}`);
		await expect(viewer.getByTestId('replay')).toBeVisible({ timeout: 1_000 });
	}).toPass({ timeout: 30_000 });
	const arenaRequests: string[] = [];
	viewer.on('request', (r) => {
		if (r.url().includes('/__arena')) arenaRequests.push(r.url());
	});
	// arena's sockets go through the same `/__arena` proxy; Vite's own HMR socket does not count
	viewer.on('websocket', (ws) => {
		if (ws.url().includes('/__arena')) arenaRequests.push(ws.url());
	});
	await viewer.reload();
	const replay = viewer.getByTestId('replay');
	await expect(replay).toBeVisible();
	await expect(viewer.getByTestId('replay-result')).toHaveText('Đen thắng · xin thua');
	for (const san of ['e4', 'e5', 'Nf3', 'Nc6']) {
		await expect(
			moveList(viewer).getByRole('button', { name: san, exact: true })
		).toBeVisible();
	}
	await expect(replay.getByText(whiteName, { exact: true })).toBeVisible();
	await expect(replay.getByText(blackName, { exact: true })).toBeVisible();

	// stepping: the first position, then three plies forward with the keyboard. Each side's clock
	// starts after its first move, so white's clock first changes with its second move (ply 3,
	// which also adds the increment)
	await viewer.getByRole('button', { name: 'Nước đầu' }).click();
	const clockW = replay.locator('[data-side="w"]');
	const atStart = await clockW.textContent();
	for (let i = 0; i < 3; i++) await viewer.keyboard.press('ArrowRight');
	await expect(
		moveList(viewer).getByRole('button', { name: 'Nf3', exact: true })
	).toHaveAttribute('aria-current', 'true');
	await expect(clockW).not.toHaveText(atStart ?? '');

	const pgn = await viewer.request.get(`/game/${id}/pgn`);
	expect(pgn.status()).toBe(200);
	expect(pgn.headers()['content-disposition']).toBe(`attachment; filename="${id}.pgn"`);
	const text = await pgn.text();
	expect(text).toContain(`[White "${whiteName}"]`);
	expect(text).toContain(`[Black "${blackName}"]`);
	expect(text).toContain('[%clk');
	expect(text).toMatch(/1\. e4 \{ \[%clk [\d:]+\] \} e5/);
	// names, never the user ids arena knows them by
	expect(text).not.toContain(`"${alice.id}"`);
	expect(text).not.toContain(`"${bob.id}"`);
	expect(arenaRequests).toEqual([]);

	// the profile lists the game, the leaderboard still has nobody (far under its game minimum)
	await viewer.goto(`/players/${whiteName}`);
	await expect(viewer.locator(`a[href$="/game/${id}"]`)).toBeVisible();
	await viewer.goto('/leaderboard/blitz');
	await expect(viewer.getByText(/Chưa có ai đủ điều kiện|Bảng hệ số chưa có ai/)).toBeVisible();
	expect(errors).toEqual([]);
	await Promise.all([ctxA.close(), ctxB.close(), ctxViewer.close()]);
});
