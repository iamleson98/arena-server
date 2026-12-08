import { existsSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { ARENA_BINARY } from '../playwright.arena.config.ts';
import { createPlayer, signIn } from './players.ts';

test.skip(
	!existsSync(ARENA_BINARY),
	`arena binary not built (${ARENA_BINARY}): run \`cargo build --release -p arena-server\` at the repository root, or set ARENA_SERVER_DIR`
);

const GAME_URL = /\/game\/([0-9A-Za-z]{8})$/;

/** The colour at the bottom of the board: a8 in the top-left corner means white. */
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

async function dragMove(page: Page, from: string, to: string): Promise<void> {
	await page.locator(`[data-square="${from}"]`).dragTo(page.locator(`[data-square="${to}"]`));
}

const moveList = (page: Page) => page.getByRole('region', { name: 'Các nước đi' });

test('two players quick-pair a rated 5+3, play, a guest watches, resign shows result and rating', async ({
	browser
}) => {
	// fresh ids per run: a reused arena server remembers earlier games of a user
	const base = 1000 + Math.floor(Math.random() * 1_000_000);
	const alice = createPlayer(base, `E2E${base}`);
	const bob = createPlayer(base + 1, `E2E${base + 1}`);
	const [ctxA, ctxB, ctxGuest] = await Promise.all([
		browser.newContext(),
		browser.newContext(),
		browser.newContext()
	]);
	await signIn(ctxA, alice);
	await signIn(ctxB, bob);
	const a = await ctxA.newPage();
	const b = await ctxB.newPage();
	const guest = await ctxGuest.newPage();
	const errors: string[] = [];
	for (const page of [a, b, guest]) page.on('pageerror', (e) => errors.push(e.message));

	await a.goto('/play');
	await b.goto('/play');
	const tile = (page: Page) => page.getByRole('button', { name: 'Tìm đối thủ 5+3' });
	await tile(a).click();
	await expect(a.getByText('Đang tìm đối thủ 5+3…')).toBeVisible();
	await tile(b).click();

	await a.waitForURL(GAME_URL, { timeout: 20_000 });
	await b.waitForURL(GAME_URL, { timeout: 20_000 });
	const id = GAME_URL.exec(a.url())![1]!;
	expect(GAME_URL.exec(b.url())![1]).toBe(id);

	const white = (await colourOf(a)) === 'w' ? a : b;
	const black = white === a ? b : a;
	expect(await colourOf(black)).toBe('b');
	await expect(white.getByText('Đến lượt bạn')).toBeVisible();

	await tapMove(white, 'e2', 'e4');
	await expect(moveList(black).getByRole('button', { name: 'e4', exact: true })).toBeVisible();
	await dragMove(black, 'e7', 'e5');
	await expect(moveList(white).getByRole('button', { name: 'e5', exact: true })).toBeVisible();
	await tapMove(white, 'g1', 'f3');
	await expect(moveList(black).getByRole('button', { name: 'Nf3', exact: true })).toBeVisible();

	// a guest finds the game on /watch and follows it over the guest socket
	await guest.goto('/watch');
	const link = guest.getByRole('link', { name: new RegExp(alice.name) });
	await expect(async () => {
		await guest.reload();
		await expect(link).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 20_000 });
	await link.click();
	await guest.waitForURL(new RegExp(`/game/${id}$`));
	await expect(moveList(guest).getByRole('button', { name: 'Nf3', exact: true })).toBeVisible();
	await expect(guest.getByText('Bạn đang xem ván này.')).toBeVisible();

	await tapMove(black, 'b8', 'c6');
	await expect(moveList(guest).getByRole('button', { name: 'Nc6', exact: true })).toBeVisible();

	// a reload mid-game resumes it; /play offers the live game from `hello.g`
	await white.reload();
	await expect(moveList(white).getByRole('button', { name: 'Nc6', exact: true })).toBeVisible();
	await tapMove(white, 'f1', 'c4');
	await expect(moveList(black).getByRole('button', { name: 'Bc4', exact: true })).toBeVisible();
	await black.goto('/play');
	await black.getByRole('link', { name: 'Quay lại ván cờ' }).click();
	await black.waitForURL(new RegExp(`/game/${id}$`));
	await expect(black.getByText('Đến lượt bạn')).toBeVisible();

	// resign is a two-step button
	await black.getByRole('button', { name: 'Xin thua' }).click();
	await black.getByRole('button', { name: 'Bấm lần nữa để xin thua' }).click();
	for (const page of [white, black, guest]) {
		await expect(page.getByText('Trắng thắng · xin thua')).toBeVisible();
	}
	await expect(white.getByText(/Rating của bạn: 1500 → \d+ \(\+\d+\)/)).toBeVisible({
		timeout: 15_000
	});
	await expect(white.getByRole('button', { name: 'Đấu lại' })).toBeVisible();

	const shots = process.env.ARENA_SCREENSHOTS ?? 'test-results';
	await white.screenshot({ path: `${shots}/arena-play-white.png`, fullPage: true });
	await guest.screenshot({ path: `${shots}/arena-play-guest.png`, fullPage: true });
	expect(errors).toEqual([]);
	await Promise.all([ctxA.close(), ctxB.close(), ctxGuest.close()]);
});
