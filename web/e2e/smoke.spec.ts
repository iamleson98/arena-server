import { expect, test } from '@playwright/test';

test('Vietnamese home renders the shell with cacheable, cookie-free HTML', async ({ page }) => {
	const violations: string[] = [];
	page.on('console', (message) => {
		if (/content security policy/i.test(message.text())) violations.push(message.text());
	});

	const response = await page.goto('/');
	expect(response?.headers()['cache-control']).toBe(
		'public, s-maxage=30, stale-while-revalidate=120'
	);
	expect(response?.headers()['set-cookie']).toBeUndefined();
	expect(response?.headers()['content-security-policy']).toContain("script-src 'self'");

	await expect(page.locator('html')).toHaveAttribute('lang', 'vi');
	await expect(
		page.getByRole('heading', { level: 1, name: 'Giải cờ vua Học Vui' })
	).toBeVisible();
	await expect(page.getByText('Sự kiện độc lập')).toBeVisible();
	expect(violations).toEqual([]);
});

test('English lives under /en and the switch keeps the page', async ({ page }) => {
	await page.goto('/en/standings');
	await expect(page.locator('html')).toHaveAttribute('lang', 'en');
	await expect(page.getByRole('heading', { level: 1, name: 'Standings' })).toBeVisible();
	await expect(page.getByText('Independent event, not affiliated with')).toBeVisible();
	await expect(page.getByRole('link', { name: 'Chuyển sang Tiếng Việt' })).toHaveAttribute(
		'href',
		'/standings'
	);
});

test('theme toggle switches data-theme and is remembered', async ({ page }) => {
	await page.goto('/');
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	await page.getByRole('button', { name: 'Chuyển sang giao diện sáng' }).click();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
	await page.reload();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('/api/time and /healthz answer and are never cached', async ({ request }) => {
	const time = await request.get('/api/time');
	expect(time.headers()['cache-control']).toBe('no-store');
	expect(typeof (await time.json()).now).toBe('number');

	const health = await request.get('/healthz');
	expect(health.status()).toBe(200);
	expect(health.headers()['cache-control']).toBe('no-store');
});
