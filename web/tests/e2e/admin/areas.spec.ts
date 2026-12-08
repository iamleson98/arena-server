import { expect, test } from '@playwright/test';
import { collectErrors, fresh, shot, signIn } from './support.ts';

// The audit, rules, announcements and sync areas in a real browser.
test.describe.configure({ mode: 'serial' });

test('previews the rules text, and posts then ends an announcement', async ({ page, context }) => {
	const errors = collectErrors(page);
	await signIn(context, fresh());
	await page.goto('/admin/rules?lang=en');
	await page.getByLabel(/Rules \(Vietnamese/).fill('## Điều 1\n\nLuật **mới**.');
	await page.getByLabel(/Rules \(English/).fill('## Article 1\n\nNew **rules**.');
	await expect(
		page.getByTestId('rules-preview').getByRole('heading', { name: 'Article 1' })
	).toBeVisible();
	// publishing is not clicked here: a new version in force would change what the public specs read
	// (the publish action is covered by tests/admin/actions.test.ts)
	await expect(page.getByTestId('rules-version').first()).toContainText('In force');

	await page.goto('/admin/announcements?lang=en');
	const text = `E2E announcement ${Date.now().toString(36)}`;
	await page.getByLabel('Text (Vietnamese)').fill(`${text} vi`);
	await page.getByLabel('Text (English)').fill(`${text} en`);
	await page.getByTestId('create-announcement').click();
	await expect(page.getByTestId('announcement-created')).toBeVisible();
	const row = page.getByTestId('announcement-row').filter({ hasText: text });
	await expect(row).toContainText('Showing');
	await row.getByTestId('end-announcement').click();
	await page.getByTestId('end-announcement-confirm').click();
	await expect(
		page
			.getByTestId('announcements-past')
			.getByTestId('announcement-row')
			.filter({ hasText: text })
	).toBeVisible();
	await shot(page, 'announcements-en-1280');
	expect(errors).toEqual([]);
});

test('sync: the finished tournaments can be marked for a resync', async ({ page, context }) => {
	const errors = collectErrors(page);
	await signIn(context, fresh());
	await page.goto('/admin/sync');
	await expect(page.getByTestId('sync-status')).toContainText('Token tổ chức');
	// the demo season has finished tournaments
	await page.getByTestId('resync').first().click();
	await expect(page.getByTestId('recon-row').first()).toContainText('Đã đánh dấu');
	await expect(page.getByTestId('sync-status')).toContainText('chạy ngay');
	expect(errors).toEqual([]);
});

// last: the earlier tests of this file leave audit rows to read
test('the audit log needs a step-up to be read, verifies the hash chain in steps and opens a row', async ({
	page,
	context
}) => {
	const errors = collectErrors(page);
	await signIn(context, null);
	await page.goto('/admin/audit');
	// a read of the log without a step-up is sent to the verification page and back
	await expect(page).toHaveURL(/\/admin\/verify\?returnTo=/);

	await signIn(context, fresh());
	await page.goto('/admin/audit');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nhật ký');

	await page.getByTestId('verify-chain').click();
	await expect(page.getByTestId('verify-result')).toContainText('Chuỗi băm hợp lệ');
	await expect(page.getByTestId('verify-progress')).toContainText(
		/Đã kiểm tra [0-9.]+ \/ [0-9.]+ bản ghi/
	);

	const details = page.getByTestId('audit-details').first();
	await expect(details).toBeVisible();
	await details.click();
	const drawer = page.getByTestId('audit-drawer');
	await expect(drawer).toBeVisible();
	await expect(drawer.getByTestId('audit-payload')).toBeVisible();
	await shot(page, 'audit-drawer-1280');
	expect(errors).toEqual([]);
});
