import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { SHOTS, collectErrors, expectAccessible, fresh, shot, signIn } from './support.ts';

// The console shell and its read pages in a real browser: no console errors, no serious axe
// violation, usable at 375 px and 1280 px, and a screenshot of each for a human to read.

const PAGES = [
	['dashboard', '/admin'],
	['sponsors', '/admin/sponsors'],
	['sponsor-new', '/admin/sponsors/new'],
	['sync', '/admin/sync'],
	['audit', '/admin/audit'],
	['rules', '/admin/rules'],
	['announcements', '/admin/announcements'],
	['settings', '/admin/settings']
] as const;

const noHorizontalScroll = async (page: Page) => {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(overflow).toBeLessThanOrEqual(0);
};

for (const [width, height] of [
	[1280, 900],
	[375, 812]
] as const) {
	for (const [name, path] of PAGES) {
		test(`${name} at ${width}px: no console errors, accessible, no sideways scroll`, async ({
			page,
			context
		}) => {
			const errors = collectErrors(page);
			await page.setViewportSize({ width, height });
			await signIn(context, fresh());
			await page.goto(path);
			await expect(page.locator('h1').first()).toBeVisible();
			await expect(page.getByTestId('stepup-chip')).toBeVisible();
			await shot(page, `${name}-${width}`);
			await noHorizontalScroll(page);
			await expectAccessible(page);
			expect(errors).toEqual([]);
		});
	}
}

test('the console is English with ?lang=en and keeps the language across the rail', async ({
	page,
	context
}) => {
	await signIn(context, fresh());
	await page.goto('/admin?lang=en');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText('Dashboard');
	await page
		.getByRole('navigation', { name: 'Admin navigation' })
		.getByRole('link', { name: 'Sponsors' })
		.click();
	await expect(page).toHaveURL(/\/admin\/sponsors\?lang=en/);
	await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sponsors');
	await expect(page.getByTestId('stepup-chip')).toContainText('Verified');
	await shot(page, 'sponsors-en-1280');
});

test('every admin area is in the rail, with a robots noindex and no-store', async ({
	page,
	context
}) => {
	await signIn(context, fresh());
	const response = await page.goto('/admin');
	expect(response?.headers()['cache-control']).toContain('no-store');
	await expect(page.locator('meta[name="robots"]').first()).toHaveAttribute('content', 'noindex');
	const rail = page.getByRole('navigation', { name: 'Điều hướng quản trị' });
	for (const label of [
		'Mùa giải',
		'Người chơi',
		'Giải đấu',
		'Khiếu nại',
		'Báo cáo gian lận',
		'Thẩm định',
		'Nhà tài trợ',
		'Thể lệ',
		'Thông báo',
		'Đồng bộ',
		'Nhật ký',
		'Cài đặt'
	])
		await expect(rail.getByRole('link', { name: label, exact: true })).toBeVisible();
});

test('on a phone the rail is a bottom sheet menu', async ({ page, context }) => {
	await page.setViewportSize({ width: 375, height: 812 });
	await signIn(context, fresh());
	await page.goto('/admin');
	await expect(page.getByRole('navigation', { name: 'Điều hướng quản trị' })).toHaveCount(0);
	await page.getByTestId('admin-menu').click();
	const menu = page.getByRole('dialog');
	await expect(menu.getByRole('link', { name: 'Nhà tài trợ' })).toBeVisible();
	await page.waitForTimeout(400); // the sheet has slid in
	await page.screenshot({ path: path.join(SHOTS, 'menu-375.png') });
	await menu.getByRole('link', { name: 'Đồng bộ' }).click();
	await expect(page).toHaveURL(/\/admin\/sync/);
	await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the step-up chip counts down in the browser without any request', async ({
	page,
	context
}) => {
	await signIn(context, Date.now() + 90_000);
	await page.goto('/admin');
	const chip = page.getByTestId('stepup-chip');
	await expect(chip).toContainText(/1:[0-9]{2}/);
	const first = await chip.innerText();
	const requests: string[] = [];
	page.on('request', (request) => requests.push(request.url()));
	await expect.poll(async () => chip.innerText(), { timeout: 5000 }).not.toBe(first);
	expect(requests.filter((url) => url.includes('/admin'))).toEqual([]);
});

test('"Verify now" opens the step-up dialog over the console and it closes again', async ({
	page,
	context
}) => {
	await signIn(context, null);
	await page.goto('/admin');
	await expect(page.getByTestId('stepup-chip')).toContainText('Chưa xác minh');
	await page.getByRole('button', { name: 'Xác minh ngay' }).click();
	const prompt = page.getByTestId('step-up-prompt');
	await expect(prompt).toBeVisible();
	await shot(page, 'stepup-dialog-1280');
	await page.keyboard.press('Escape');
	await expect(prompt).toBeHidden();
});

for (const [lang, retry, notFound] of [
	['vi', 'Thử lại', 'Không tìm thấy trang hoặc mục này.'],
	['en', 'Try again', 'That page or item was not found.']
] as const) {
	test(`an error page offers a retry that keeps the console alive (${lang})`, async ({
		page,
		context
	}) => {
		await signIn(context, fresh());
		await page.goto(`/admin/sponsors/does-not-exist?lang=${lang}`);
		await expect(page.getByRole('alert')).toContainText(notFound);
		const button = page.getByTestId('error-retry');
		await expect(button).toHaveText(retry);
		await button.click();
		await expect(page.getByRole('alert')).toContainText(notFound);
		await expect(page.getByTestId('stepup-chip')).toBeVisible();
	});
}
