import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// Accounts in the browser: password sign-in against the demo seed, and a full sign-up and
// password reset through the dev mail outbox (MAIL_OUTBOX_DIR of playwright.config.ts), the way
// a person follows the link in their inbox.
const OUTBOX = path.resolve('data/e2e-outbox');
const DEMO_EMAIL = 'demo_player@demo.test';
const DEMO_PASSWORD = 'demo-password-2026';
/** The password field (its label ends with the required marker), not "new password". */
const PASSWORD_LABEL = /^Mật khẩu[\s*]*$/;

/** The newest link (with its fragment token) mailed to `email`, or null. */
function linkFor(email: string, page: string): string | null {
	if (!existsSync(OUTBOX)) return null;
	for (const file of readdirSync(OUTBOX).sort().reverse()) {
		const text = readFileSync(path.join(OUTBOX, file), 'utf8');
		if (!text.includes(`To: ${email}\n`)) continue;
		const match = new RegExp(`https?://\\S+${page}#[A-Za-z0-9_-]{43}`).exec(text);
		if (match) return new URL(match[0]).pathname + new URL(match[0]).hash;
	}
	return null;
}

async function awaitLink(email: string, page: string): Promise<string> {
	await expect.poll(() => linkFor(email, page), { timeout: 10_000 }).not.toBeNull();
	return linkFor(email, page) ?? '';
}

async function signIn(page: Page, email: string, password: string) {
	await page.goto('/signin');
	await page.getByLabel('Email').fill(email);
	await page.getByLabel(PASSWORD_LABEL).fill(password);
	await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
}

test('signs in with email and password, shows the account and signs out', async ({ page }) => {
	await signIn(page, DEMO_EMAIL, 'not the password');
	await expect(page.getByText('Email hoặc mật khẩu không đúng.')).toBeVisible();
	await expect(page).toHaveURL(/\/signin$/);

	await page.getByLabel(PASSWORD_LABEL).fill(DEMO_PASSWORD);
	await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
	await expect(page).toHaveURL(/\/me$/);
	const settings = page.getByTestId('account-settings');
	await expect(settings.getByTestId('account-name')).toContainText('demo_player');
	await expect(settings.getByTestId('account-email')).toContainText(DEMO_EMAIL);

	await settings.getByRole('button', { name: 'Đăng xuất', exact: true }).click();
	await page.goto('/me');
	await expect(page.getByTestId('me-signed-out')).toBeVisible();
	await expect(page.getByTestId('account-settings')).toHaveCount(0);
});

test('signs up through the emailed link, then resets the password', async ({ page }) => {
	const id = `${Date.now()}`.slice(-7);
	const email = `e2e-${id}@example.org`;
	const name = `e2e_${id}`;

	await page.goto('/signup');
	await page.getByLabel('Email').fill(email);
	await page.getByRole('button', { name: 'Gửi liên kết' }).click();
	await expect(page.getByTestId('signup-sent')).toBeVisible();

	// the link opens in a fresh tab, as from a mail client
	const signupLink = await awaitLink(email, '/signup');
	await page.goto('about:blank');
	await page.goto(signupLink);
	await expect(page.getByTestId('signup-finish')).toBeVisible();
	// the token left the address bar once read
	await expect.poll(() => new URL(page.url()).hash).toBe('');
	await page.getByLabel('Tên hiển thị').fill(name);
	await page.getByLabel('Ngày sinh').fill('2000-05-01');
	await page.getByRole('checkbox', { name: 'Tôi đã đọc và đồng ý với thể lệ' }).check();
	await page.getByLabel(PASSWORD_LABEL).fill('a long enough passphrase');
	await page.getByLabel('Nhập lại mật khẩu').fill('a long enough passphrase');
	await page.getByRole('button', { name: 'Tạo tài khoản' }).click();
	await expect(page).toHaveURL(/\/me$/);
	await expect(page.getByTestId('account-name')).toContainText(name);

	// a reset from another browser context ends this session too
	const other = await page.context().browser()!.newContext();
	const reset = await other.newPage();
	await reset.goto('/reset');
	await reset.getByLabel('Email').fill(email);
	await reset.getByRole('button', { name: 'Gửi liên kết' }).click();
	await expect(reset.getByTestId('reset-sent')).toBeVisible();
	await reset.goto(await awaitLink(email, '/reset'));
	await reset.getByLabel('Mật khẩu mới').fill('a different passphrase');
	await reset.getByLabel('Nhập lại mật khẩu').fill('a different passphrase');
	await reset.getByRole('button', { name: 'Đổi mật khẩu' }).click();
	await expect(reset.getByTestId('reset-done')).toBeVisible();
	await other.close();

	await page.goto('/me');
	await expect(page.getByTestId('me-signed-out')).toBeVisible();
	await signIn(page, email, 'a long enough passphrase');
	await expect(page.getByText('Email hoặc mật khẩu không đúng.')).toBeVisible();
	await signIn(page, email, 'a different passphrase');
	await expect(page).toHaveURL(/\/me$/);
});
