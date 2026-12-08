import { expect, test } from '@playwright/test';
import {
	collectErrors,
	fresh,
	insertSponsor,
	logoPng,
	shot,
	signIn,
	stepUpNow,
	withDb
} from './support.ts';

const isActive = (id: string): number =>
	withDb(
		(db) =>
			(db.prepare('select active from sponsor where id = ?').get(id) as { active: number })
				.active
	);

// The sponsor console in a real browser against `node build` and the seeded demo database. One
// admin account: the tests run one after another.
test.describe.configure({ mode: 'serial' });

const unique = `E2E Sponsor ${Date.now().toString(36)}`;

type PublicList = Record<
	'title' | 'gold' | 'silver' | 'bronze',
	{ name: string; amount?: number; currency?: string }[]
>;
async function publicSponsor(request: import('@playwright/test').APIRequestContext) {
	const body = (await (await request.get('/api/sponsors')).json()) as PublicList;
	return Object.values(body)
		.flat()
		.find((s) => s.name === unique);
}

test('creates a sponsor with a generated logo and a private amount, and the amount goes public only when switched on', async ({
	page,
	context,
	request
}) => {
	const errors = collectErrors(page);
	await signIn(context, fresh());
	await page.goto('/admin/sponsors/new');
	await expect(page.getByTestId('stepup-chip')).toHaveAttribute('data-verified', 'true');

	await page.getByLabel(/^Tên/).fill(unique);
	await page.getByRole('combobox', { name: /Hạng/ }).click();
	await page.getByRole('option', { name: 'Vàng' }).click();
	await page.getByLabel(/Đường dẫn trang web/).fill('https://e2e-sponsor.example.com/hello');
	await expect(page.getByTestId('link-host')).toContainText('e2e-sponsor.example.com');
	await page.getByLabel('Giới thiệu ngắn (tiếng Việt)').fill('Đồng hành cùng giải cờ');
	await page.getByLabel('Giới thiệu ngắn (English)').fill('Partner of the season');
	await page
		.getByTestId('logo-input')
		.setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: await logoPng() });
	await expect(page.getByTestId('logo-preview')).toBeVisible();

	// the amount: private by default, the switch only works once an amount is set
	const show = page.getByRole('switch', { name: /Hiển thị số tiền công khai/ });
	await expect(show).toBeDisabled();
	await page.getByLabel('Số tiền', { exact: true }).fill('2500000');
	await expect(show).toBeEnabled();

	// the live preview is the public block for that tier, without the private amount
	const preview = page.getByTestId('sponsor-preview');
	await expect(preview).toContainText(unique);
	await expect(preview).toContainText('Đồng hành cùng giải cờ');
	await expect(preview).not.toContainText('2.500.000');
	await show.click();
	await expect(preview).toContainText('2.500.000');
	await show.click();
	await expect(preview).not.toContainText('2.500.000');

	await page.getByTestId('save-sponsor').click();
	await expect(page).toHaveURL(/\/admin\/sponsors\/[0-9A-Z]{26}\?saved=created/);
	await expect(page.getByTestId('saved')).toBeVisible();
	await expect(page.getByTestId('logo-preview')).toBeVisible();

	// public: listed, but the amount is private
	const listed = await publicSponsor(request);
	expect(listed?.name).toBe(unique);
	expect(listed?.amount).toBeUndefined();

	// the list shows it, with its amount marked private
	await page.goto('/admin/sponsors');
	const row = page.getByTestId('sponsor-table').locator('tr', { hasText: unique });
	await expect(row).toContainText('riêng tư');
	await expect(row).toContainText('2.500.000');
	await expect(page.getByTestId('money-totals')).toContainText('VND');

	// switch the amount on: saved, previewed and public
	await row.getByTestId('sponsor-name').click();
	await page.getByRole('switch', { name: /Hiển thị số tiền công khai/ }).click();
	await page.getByTestId('logo-input').setInputFiles({
		name: 'logo2.png',
		mimeType: 'image/png',
		buffer: await logoPng(1200, 300)
	});
	await page.getByTestId('save-sponsor').click();
	await expect(page.getByTestId('saved')).toContainText('Đã lưu');
	await expect(page.getByTestId('saved')).toContainText(
		/Logo đã được mã hóa lại: (PNG|WEBP), 480x120/
	);
	await expect.poll(async () => (await publicSponsor(request))?.amount).toBe(2_500_000);
	expect(await publicSponsor(request)).toMatchObject({ amount: 2_500_000, currency: 'VND' });

	// hide it from the list: it leaves the public list
	await page.goto('/admin/sponsors');
	const listed2 = page.getByTestId('sponsor-table').locator('tr', { hasText: unique });
	await listed2.getByTestId('toggle-active').click();
	await expect(listed2).toContainText('Đang ẩn');
	expect(await publicSponsor(request)).toBeUndefined();

	expect(errors).toEqual([]);
});

test('reorders with the move buttons in one save, hides a sponsor, and the public list follows', async ({
	page,
	context,
	request
}) => {
	const errors = collectErrors(page);
	const stamp = Date.now().toString(36);
	insertSponsor(`Order A ${stamp}`, { sort_order: 0 });
	insertSponsor(`Order B ${stamp}`, { sort_order: 1 });
	await signIn(context, fresh());
	await page.goto('/admin/sponsors');

	const names = () => page.getByTestId('order-row').locator('span.truncate').allTextContents();
	const before = await names();
	const b = before.findIndex((n) => n === `Order B ${stamp}`);
	const a = before.findIndex((n) => n === `Order A ${stamp}`);
	expect(a).toBeGreaterThanOrEqual(0);
	await expect(page.getByTestId('order-save')).toBeDisabled();

	// B moves above A (they are neighbours in the order)
	await page.getByTestId('order-row').nth(b).getByTestId('order-up').click();
	await expect(page.getByTestId('order-save')).toBeEnabled();
	const moved = await names();
	expect(moved.indexOf(`Order B ${stamp}`)).toBeLessThan(moved.indexOf(`Order A ${stamp}`));
	await page.getByTestId('order-save').click();
	await expect(page.getByTestId('order-panel').getByRole('status').last()).toContainText(
		'Đã lưu thứ tự'
	);
	await page.reload();
	expect(await names()).toEqual(moved);

	// hide A: its status flips and it leaves the public list
	const row = page.getByTestId('sponsor-table').locator('tr', { hasText: `Order A ${stamp}` });
	await row.getByTestId('toggle-active').click();
	await expect(row).toContainText('Đang ẩn');
	const body = (await (await request.get('/api/sponsors')).json()) as PublicList;
	expect(
		Object.values(body)
			.flat()
			.some((s) => s.name === `Order A ${stamp}`)
	).toBe(false);

	expect(errors).toEqual([]);
});

test('an expired step-up opens the prompt and shows no success; once stepped up the same click works', async ({
	page,
	context
}) => {
	const name = `Expired ${Date.now().toString(36)}`;
	const id = insertSponsor(name);
	const token = await signIn(context, Date.now() - 60_000);
	await page.goto('/admin/sponsors');
	await expect(page.getByTestId('stepup-chip')).toHaveAttribute('data-verified', 'false');
	await expect(page.getByTestId('stepup-chip')).toContainText('Chưa xác minh');

	const row = page.getByTestId('sponsor-table').locator('tr', { hasText: name });
	await row.getByTestId('toggle-active').click();
	const prompt = page.getByTestId('step-up-prompt');
	await expect(prompt).toBeVisible();
	// the mutation was refused: nothing may say it worked, and nothing changed
	await expect(row).not.toContainText('Đang ẩn');
	await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
	expect(isActive(id)).toBe(1);
	await shot(page, 'stepup-refused-1280');

	// close the prompt, step up (as a correct code would), and the same click is accepted
	await page.keyboard.press('Escape');
	await expect(prompt).toBeHidden();
	stepUpNow(token);
	await row.getByTestId('toggle-active').click();
	await expect(row).toContainText('Đang ẩn');
	expect(isActive(id)).toBe(0);
	// the header takes the new step-up on the next load
	await page.reload();
	await expect(page.getByTestId('stepup-chip')).toHaveAttribute('data-verified', 'true');
});
