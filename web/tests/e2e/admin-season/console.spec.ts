import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import {
	FINAL,
	LIVE,
	collectErrors,
	expectAccessible,
	fresh,
	noHorizontalScroll,
	shot,
	signIn,
	stepUpNow,
	withDb
} from './support.ts';

// The season console in a real browser against `node build` and the seeded demo database: seasons
// (planner, invitations), participants, tournaments, appeals, flag reports and the review page.
// The sync engine is not running in this server, so the organizer actions say so; creating
// tournaments against the mock Lichess is covered by the vitest suite (tests/admin-season).
test.describe.configure({ mode: 'serial' });

test('seasons: the list, the planner and an invitation whose code is shown once', async ({
	page,
	context
}) => {
	const errors = collectErrors(page);
	await signIn(context, fresh());
	await page.goto('/admin/seasons');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mùa giải');
	const list = page.getByTestId('seasons-list');
	await expect(list).toContainText('Mùa 2');
	await expect(list).toContainText('Mùa 1');
	await expect(list).toContainText('Đang diễn ra');
	await expect(list).toContainText('Đã chốt');
	await expect(list).toContainText('ICT');
	await shot(page, 'seasons-list-1280');
	await expectAccessible(page);

	await page.goto('/admin/seasons/new');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mùa giải mới');
	await expect(page.getByLabel('Bảng điểm theo hạng')).toHaveValue(
		'25, 18, 15, 12, 10, 8, 6, 4, 2, 1'
	);
	// an empty season is refused in words, in the page's language, before anything is sent
	await page.getByTestId('season-save').click();
	await expect(page.getByText('Bắt buộc nhập.').first()).toBeVisible();
	await shot(page, 'season-new-1280');
	await expectAccessible(page);

	await page.goto(`/admin/seasons/${LIVE}`);
	await expect(page.getByTestId('overview')).toContainText('Đang diễn ra');
	await expect(page.getByTestId('locked-note')).toContainText('chỉ sửa được tên');
	await expect(page.getByTestId('planner')).toContainText('Lập lịch giải đấu');
	const rows = page.getByTestId('plan-row');
	await expect(rows.first()).toBeVisible();
	expect(await rows.count()).toBeGreaterThan(5);
	await expect(page.getByTestId('plan-table')).toContainText('Arena');

	// the dry run is a person's own request and changes nothing
	await page.getByTestId('plan-check').click();
	await expect(page.getByTestId('dry-run')).toContainText('Hạn mức Lichess');
	await expect(page.getByTestId('dry-run')).toContainText('Giới hạn theo tuần');

	// creating on Lichess without the sync engine says so, and stops at the first row
	await page.getByTestId('plan-create').click();
	await expect(page.getByTestId('plan-confirm-dialog')).toBeVisible();
	await page.getByTestId('plan-create-confirm').click();
	await expect(page.getByTestId('plan-outcome').first()).toContainText(
		'Bộ đồng bộ Lichess không chạy'
	);
	await expect(page.getByTestId('plan-outcome')).toHaveCount(await rows.count());

	// an invitation: the full link once, never again
	await page.getByTestId('invite-create').click();
	const created = page.getByTestId('invite-created');
	await expect(created).toBeVisible();
	const link = await created.getByTestId('invite-link').inputValue();
	expect(link).toMatch(/\/join\/[A-Za-z0-9_-]{16}$/);
	await expect(page.getByTestId('invites')).toContainText('Còn hiệu lực');
	await shot(page, 'season-detail-1280');
	await page.reload();
	await expect(page.getByTestId('invite-created')).toHaveCount(0);
	const code = link.split('/join/')[1]!;
	expect(await page.content()).not.toContain(code);
	await expect(page.getByTestId('invites')).toContainText('Còn hiệu lực');

	// revoking asks for a reason and then marks it revoked
	await page.getByTestId('revoke-invite').first().click();
	await page.getByTestId('revoke-invite-dialog').getByLabel('Lý do').fill('e2e cleanup');
	await page.getByTestId('revoke-invite-confirm').click();
	await expect(page.getByTestId('invites')).toContainText('Đã thu hồi');
	await expectAccessible(page);
	expect(errors).toEqual([]);
});

test('participants: filters, the detail drawer and an export with no more than four columns', async ({
	page,
	context
}) => {
	const errors = collectErrors(page);
	await signIn(context, fresh());
	await page.goto('/admin/participants');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText('Người chơi');
	const list = page.getByTestId('participants-list');
	await expect(list).toContainText('Đang chơi');
	await shot(page, 'participants-1280');
	await expectAccessible(page);

	// the filter reloads the page with the query
	await page.goto(`/admin/participants?season=${LIVE}&status=dq`);
	await expect(page.getByTestId('participants-list').or(page.getByTestId('empty'))).toBeVisible();

	await page.goto(`/admin/participants?season=${LIVE}&q=a`);
	const shown = await page.getByTestId('participant-open').count();
	expect(shown).toBeGreaterThan(0);
	await page.getByTestId('participant-open').first().click();
	const drawer = page.getByTestId('participant-drawer');
	await expect(drawer).toBeVisible();
	await expect(drawer.getByTestId('participant-actions')).toBeVisible();
	await shot(page, 'participant-drawer-1280');
	await drawer.getByTestId('participant-remove').click();
	const dialog = page.getByTestId('participant-remove-form-dialog');
	await expect(dialog).toBeVisible();
	await expect(dialog.getByLabel('Lý do')).toBeVisible();
	// a removal without a reason is refused before it is sent
	await page.getByTestId('participant-remove-form-confirm').click();
	await expect(dialog.getByText('Cần lý do từ 3 đến 500 ký tự.')).toBeVisible();
	await page.keyboard.press('Escape');

	const download = page.waitForEvent('download');
	await page.getByTestId('participants-export').click();
	const file = await (await download).path();
	const lines = readFileSync(file, 'utf8')
		.replace(/^\uFEFF/, '')
		.trim()
		.split(/\r?\n/);
	expect(lines[0]).toBe('"username","status","band","joinedAt"');
	expect(lines.length).toBe(shown + 1);
	for (const line of lines.slice(1)) expect(line.split('","')).toHaveLength(4);
	expect(errors).toEqual([]);
});

test('tournaments: the mirror with the organizer intent, and the organizer actions explained', async ({
	page,
	context
}) => {
	const errors = collectErrors(page);
	await signIn(context, fresh());
	await page.goto('/admin/tournaments');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText('Giải đấu');
	await expect(page.getByTestId('tournaments-list')).toContainText('Lichess');
	await expect(page.getByTestId('organizer-off')).toContainText('SYNC_ENABLED');
	await shot(page, 'tournaments-1280');
	await expectAccessible(page);
	expect(errors).toEqual([]);
});

test('appeals and flag reports are evidence: a step-up is asked for, then a decision needs a reply', async ({
	page,
	context
}) => {
	const errors = collectErrors(page);
	const token = await signIn(context, null);
	await page.goto('/admin/appeals');
	await expect(page).toHaveURL(/\/admin\/verify\?returnTo=/);
	await page.goto('/admin/flags');
	await expect(page).toHaveURL(/\/admin\/verify\?returnTo=/);
	stepUpNow(token);

	const participant = withDb(
		(db) =>
			db
				.prepare(
					`select user_id as id from season_participant where season_id = ? and status = 'active' order by user_id desc limit 1`
				)
				.get(LIVE) as { id: string }
	).id;
	withDb((db) => {
		db.prepare(
			`insert into appeal (id, season_id, user_id, text, status, deadline_at, created_at)
			 values ('e2e-appeal', ?, ?, 'Tôi đã chơi trung thực.', 'open', ?, ?)`
		).run(LIVE, participant, Date.now() + 86_400_000, Date.now() - 3_600_000);
		db.prepare(
			`insert into flag_report (id, season_id, user_id, note, status, created_by, created_at)
			 values ('e2e-flag', ?, ?, 'e2e: Lichess marked the account', 'open', 'sync', ?)`
		).run(LIVE, participant, Date.now() - 3_600_000);
	});
	try {
		await page.goto('/admin/appeals');
		const card = page.getByTestId('appeal').first();
		await expect(card).toContainText('Tôi đã chơi trung thực.');
		await expect(card).toContainText('Hạn của khiếu nại này');
		await shot(page, 'appeals-1280');
		await expectAccessible(page);
		await card.getByTestId('appeal-decide').click();
		await expect(card.getByText('Bắt buộc nhập.')).toBeVisible();
		await card
			.getByLabel('Phản hồi gửi cho người khiếu nại')
			.fill('Chúng tôi đã xem lại các ván.');
		await card.getByTestId('appeal-decide').click();
		await expect(page.getByTestId('appeals-notice')).toContainText('Đã ghi quyết định');
		await expect(page.getByTestId('appeal').first()).toContainText('Đã bác bỏ');

		await page.goto('/admin/flags');
		await expect(page.getByTestId('flags-binding')).toContainText('ràng buộc');
		const flag = page.getByTestId('flag').first();
		await expect(flag).toContainText('e2e: Lichess marked the account');
		await shot(page, 'flags-1280');
		await expectAccessible(page);
		await flag.getByTestId('flag-dismiss').click();
		await page
			.getByTestId('flag-dismiss-form-dialog')
			.getByLabel('Lý do')
			.fill('Lichess đã gỡ dấu');
		await page.getByTestId('flag-dismiss-form-confirm').click();
		await expect(page.getByTestId('flags-notice')).toContainText('Đã đóng báo cáo');
	} finally {
		withDb((db) => {
			db.prepare(`delete from appeal where id = 'e2e-appeal'`).run();
			db.prepare(`delete from flag_report where id = 'e2e-flag'`).run();
		});
	}
	expect(errors).toEqual([]);
});

test('review: evidence prompts a step-up, the checklist fails for a live season, the report explains itself', async ({
	page,
	context
}) => {
	const errors = collectErrors(page);
	// the review index is open; the season's page is evidence and asks for the step-up first
	const token = await signIn(context, Date.now() - 60_000);
	await page.goto('/admin/review');
	await expect(page.getByTestId('review-seasons')).toContainText('Mùa 2');
	await page.getByTestId('review-link').first().click();
	await expect(page).toHaveURL(/\/admin\/verify\?returnTo=%2Fadmin%2Freview%2F/);
	stepUpNow(token);

	await page.goto(`/admin/review/${LIVE}`);
	await expect(page.getByTestId('checklist')).toBeVisible();
	await expect(page.getByTestId('check-in_review')).toHaveAttribute('data-ok', 'false');
	await expect(page.getByTestId('check-in_review')).toContainText('không ở giai đoạn thẩm định');
	await expect(page.getByTestId('finalise')).toBeDisabled();
	await expect(page.getByTestId('finalise-disabled')).toBeVisible();
	await expect(page.getByTestId('force-resync')).toBeEnabled();
	await expect(page.getByTestId('provisional-badge')).toContainText('chờ thẩm định fair-play');

	const finalists = page.getByTestId('finalist');
	await expect(finalists.first()).toBeVisible();
	expect(await finalists.count()).toBeGreaterThan(2);
	await expect(finalists.first()).toContainText('Số đối thủ khác nhau');
	// every metric explains itself in a tooltip and in the plain-language list
	await finalists
		.first()
		.getByRole('button', { name: /Ý nghĩa của Số đối thủ/ })
		.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toContainText('Số người khác nhau');
	await page.getByTestId('look-for').locator('summary').click();
	await expect(page.getByTestId('look-for')).toContainText('Nhịp rất đều');
	await shot(page, 'review-live-1280');
	await expectAccessible(page);

	// a finalist's PGN is a download from a POST
	const download = page.waitForEvent('download');
	await finalists.first().getByTestId('finalist-pgn').click();
	expect((await download).suggestedFilename()).toMatch(/\.pgn$/);

	// disqualifying asks for a reason AND the authenticator code
	await finalists.first().getByTestId('finalist-dq').click();
	const dq = page.getByTestId('finalist-dq-form-dialog');
	await expect(dq.getByLabel('Lý do')).toBeVisible();
	await expect(dq.getByLabel('Mã xác thực hiện tại')).toBeVisible();
	await page.keyboard.press('Escape');

	// the final season: trophies with a revocation that needs a code
	await page.goto(`/admin/review/${FINAL}`);
	await expect(page.getByTestId('trophies')).toBeVisible();
	expect(await page.getByTestId('trophy').count()).toBeGreaterThan(0);
	await expect(page.getByTestId('trophies')).toContainText('Theo dõi podium 180 ngày');
	await page.getByTestId('trophy-revoke').first().click();
	const revoke = page.getByTestId('trophy-revoke-form-dialog');
	await expect(revoke.getByLabel('Mã xác thực hiện tại')).toBeVisible();
	await page.getByTestId('trophy-revoke-form-confirm').click();
	await expect(revoke.getByText('Cần lý do từ 3 đến 500 ký tự.')).toBeVisible();
	await page.keyboard.press('Escape');
	await shot(page, 'review-final-1280');
	await expectAccessible(page);
	expect(errors).toEqual([]);
});

const PAGES = [
	['seasons', '/admin/seasons'],
	['season', `/admin/seasons/${LIVE}`],
	['participants', '/admin/participants'],
	['tournaments', '/admin/tournaments'],
	['appeals', '/admin/appeals'],
	['flags', '/admin/flags'],
	['review', `/admin/review/${LIVE}`],
	['review-final', `/admin/review/${FINAL}`]
] as const;

for (const [name, url] of PAGES) {
	test(`${name}: usable at 375 px, English too, no console errors`, async ({ page, context }) => {
		const errors = collectErrors(page);
		await signIn(context, fresh());
		await page.setViewportSize({ width: 375, height: 812 });
		await page.goto(`${url}?lang=en`);
		await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
		await noHorizontalScroll(page);
		await shot(page, `${name}-375`);
		await expectAccessible(page);
		await page.setViewportSize({ width: 1280, height: 900 });
		await page.reload();
		await shot(page, `${name}-en-1280`);
		expect(errors).toEqual([]);
	});
}
