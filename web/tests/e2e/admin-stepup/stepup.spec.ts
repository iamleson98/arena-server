import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { MAIN_DB, adminCode, adminSession, resetSecondFactor } from './helpers.ts';

// The admin step-up in a real browser against `node build` and the seeded demo database: an
// expired step-up must open the prompt and show NO success, a wrong code and a lockout must be
// said in the page's language with JavaScript on, and a verified prompt re-sends the form.
// One server, one admin account: the tests run one after the other and clean up the second factor.
test.describe.configure({ mode: 'serial' });

const SESSION_COOKIE = 'dev-session';

test.beforeEach(() => resetSecondFactor(MAIN_DB));
test.afterAll(() => resetSecondFactor(MAIN_DB));

async function signIn(context: BrowserContext, verifiedUntil: number | null): Promise<string> {
	const token = adminSession(MAIN_DB, verifiedUntil);
	await context.addCookies([
		{ name: SESSION_COOKIE, value: token, url: 'http://127.0.0.1:4173' }
	]);
	return token;
}

const prompt = (page: Page) => page.getByTestId('step-up-prompt');
const done = (page: Page) => page.getByTestId('check-done');
const codeInput = (page: Page) => prompt(page).locator('input[name="code"]');

for (const [name, verifiedUntil] of [
	['never stepped up', null],
	['an expired step-up', Date.now() - 60_000]
] as const) {
	test(`${name}: a submit opens the prompt, shows no success, and verifying re-sends the form`, async ({
		page,
		context
	}) => {
		await signIn(context, verifiedUntil);
		await page.goto('/admin/stepup-check');
		await expect(page.getByTestId('check-status')).toContainText('Chưa xác minh');

		await page.getByRole('button', { name: 'Thử thao tác' }).click();
		await expect(prompt(page)).toBeVisible();
		// the mutation was refused: nothing may say it worked
		await expect(done(page)).toHaveCount(0);
		await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);

		await codeInput(page).fill(adminCode());
		await prompt(page).getByRole('button', { name: 'Xác minh' }).click();
		await expect(prompt(page)).toBeHidden();
		// verified: the very same form was sent again and was accepted, once
		await expect(done(page)).toBeVisible();
		await expect(done(page)).toHaveCount(1);
		await expect(done(page)).toContainText('Thao tác đã được chấp nhận');
	});
}

test('a stepped-up session submits without any prompt', async ({ page, context }) => {
	await signIn(context, Date.now() + 4 * 60_000);
	await page.goto('/admin/stepup-check');
	await expect(page.getByTestId('check-status')).toContainText('Xác minh còn hiệu lực');
	await page.getByRole('button', { name: 'Thử thao tác' }).click();
	await expect(done(page)).toBeVisible();
	await expect(prompt(page)).toHaveCount(0);
});

for (const [lang, wrong, button, check] of [
	['vi', /Mã không đúng hoặc đã được dùng/, 'Xác minh', 'Thử thao tác'],
	['en', /That code is wrong or already used/, 'Verify', 'Try an action']
] as const) {
	test(`the prompt says a wrong code in ${lang}, keeps the page, and accepts the right one`, async ({
		page,
		context
	}) => {
		await signIn(context, null);
		await page.goto(`/admin/stepup-check?lang=${lang}`);
		await page.getByRole('button', { name: check }).click();
		await expect(prompt(page)).toBeVisible();

		await codeInput(page).fill('000000');
		await prompt(page).getByRole('button', { name: button }).click();
		await expect(page.getByTestId('step-up-message')).toContainText(wrong);
		await expect(done(page)).toHaveCount(0);

		await codeInput(page).fill(adminCode());
		await prompt(page).getByRole('button', { name: button }).click();
		await expect(prompt(page)).toBeHidden();
		await expect(done(page)).toBeVisible();
	});
}

for (const [lang, wrong, button] of [
	['vi', /Mã không đúng hoặc đã được dùng/, 'Xác minh'],
	['en', /That code is wrong or already used/, 'Verify']
] as const) {
	test(`/admin/verify says a wrong code in ${lang} with JavaScript on, as one form message`, async ({
		page,
		context
	}) => {
		await signIn(context, null);
		await page.goto(`/admin/verify?lang=${lang}&returnTo=/admin/stepup-check`);
		await page.getByLabel(/Mã xác thực|Authenticator code/).fill('000000');
		await page.getByRole('button', { name: button }).click();
		await expect(page.getByRole('alert').filter({ hasText: wrong })).toHaveCount(1);
		// no field-level errors invented from the action's data
		await expect(page.locator('[data-invalid]')).toHaveCount(0);

		await page.getByLabel(/Mã xác thực|Authenticator code/).fill(adminCode());
		await page.getByRole('button', { name: button }).click();
		await expect(page).toHaveURL(/\/admin\/stepup-check/);
	});
}

test('five wrong codes lock the account: said in Vietnamese, then in English, and the session ends', async ({
	page,
	context,
	browser
}) => {
	await signIn(context, null);
	await page.goto('/admin/verify?lang=vi');
	const input = page.getByLabel('Mã xác thực');
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		await input.fill(String(100_000 + attempt));
		await page.getByRole('button', { name: 'Xác minh' }).click();
		if (attempt < 5) await expect(page.getByText(/Mã không đúng/)).toBeVisible();
	}
	await expect(page.getByText(/Tài khoản bị khóa tạm thời, thử lại sau 15 phút/)).toBeVisible();

	// the session that guessed the codes is dead
	const status = await page.evaluate(
		async () =>
			(
				await fetch('/admin/stepup-check', {
					headers: { 'sec-fetch-mode': 'navigate' },
					redirect: 'manual'
				})
			).status
	);
	expect(status).toBe(401);

	// a new sign-in meets the same lock, in English
	const other = await browser.newContext();
	await signIn(other, null);
	const second = await other.newPage();
	await second.goto('/admin/verify?lang=en');
	await second.getByLabel('Authenticator code').fill(adminCode());
	await second.getByRole('button', { name: 'Verify' }).click();
	await expect(second.getByText(/locked for now, try again in 1[45] minutes/)).toBeVisible();
	await other.close();
});
