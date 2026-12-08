import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { AUD, DB, EMAIL, KEY_FILE, ORIGIN, TEAM } from './constants.ts';
import { adminCode, adminSession, resetSecondFactor } from '../helpers.ts';
import { openDatabase } from '../../../../src/lib/server/db/connection.ts';

// The admin console behind the Cloudflare Access gate, in a real browser: every /admin/**
// request needs a valid assertion (and the one mapped to the admin's email), whatever the
// session, and the step-up flow works through it. `bun run test:e2e:access`.
test.describe.configure({ mode: 'serial' });

const NOW = () => Math.floor(Date.now() / 1000);

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function assertion(
	claims: Record<string, unknown> = {},
	key: string | KeyObject = readFileSync(KEY_FILE, 'utf8')
): string {
	const head = b64({ alg: 'RS256', kid: 'e2e-kid', typ: 'JWT' });
	const body = b64({
		iss: `https://${TEAM}`,
		aud: [AUD],
		exp: NOW() + 600,
		nbf: NOW() - 60,
		email: EMAIL,
		...claims
	});
	return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}

test.beforeEach(() => resetSecondFactor(DB));
test.afterAll(() => resetSecondFactor(DB));

const withSession = async (page: Page, verifiedUntil: number | null) => {
	await page
		.context()
		.addCookies([{ name: 'dev-session', value: adminSession(DB, verifiedUntil), url: ORIGIN }]);
};

test('refuses /admin/** without a valid assertion, even with an admin session', async ({
	page,
	request
}) => {
	await withSession(page, Date.now() + 60_000);
	const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
	// a key the server does not know: its signature must never verify
	const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
	for (const [label, headers] of [
		['no assertion', {}],
		['garbage', { 'cf-access-jwt-assertion': 'garbage' }],
		['expired', { 'cf-access-jwt-assertion': assertion({ exp: NOW() - 3600 }) }],
		['another application', { 'cf-access-jwt-assertion': assertion({ aud: ['other'] }) }],
		[
			'another team',
			{ 'cf-access-jwt-assertion': assertion({ iss: 'https://evil.cloudflareaccess.com' }) }
		],
		['a forged signature', { 'cf-access-jwt-assertion': assertion({}, other) }],
		[
			'not the mapped email',
			{ 'cf-access-jwt-assertion': assertion({ email: 'someone@example.org' }) }
		],
		[
			'a service token (no email)',
			{ 'cf-access-jwt-assertion': assertion({ email: undefined }) }
		]
	] as const) {
		for (const path of ['/admin/stepup-check', '/admin/verify', '/admin/enrol']) {
			const response = await request.get(path, {
				headers: { cookie, ...headers },
				maxRedirects: 0
			});
			expect(response.status(), `${label} ${path}`).toBe(403);
		}
	}
});

test('lets the public site through without any assertion', async ({ request }) => {
	expect((await request.get('/')).status()).toBe(200);
	expect((await request.get('/healthz')).status()).toBe(200);
});

test('with the assertion and no session it is a 401, with both the console loads', async ({
	page,
	request
}) => {
	const headers = { 'cf-access-jwt-assertion': assertion() };
	expect((await request.get('/admin/stepup-check', { headers })).status()).toBe(401);
	await page.context().setExtraHTTPHeaders(headers);
	await withSession(page, null);
	const response = await page.goto('/admin/stepup-check');
	expect(response?.status()).toBe(200);
	await expect(page.getByRole('heading', { name: 'Kiểm tra xác minh hai bước' })).toBeVisible();
});

test('the step-up works through the gate and the audit row carries the Access identity', async ({
	page
}) => {
	await page.context().setExtraHTTPHeaders({ 'cf-access-jwt-assertion': assertion() });
	await withSession(page, null);
	await page.goto('/admin/stepup-check');
	await page.getByRole('button', { name: 'Thử thao tác' }).click();
	const prompt = page.getByTestId('step-up-prompt');
	await expect(prompt).toBeVisible();
	await expect(page.getByTestId('check-done')).toHaveCount(0);
	await prompt.locator('input[name="code"]').fill(adminCode());
	await prompt.getByRole('button', { name: 'Xác minh' }).click();
	await expect(page.getByTestId('check-done')).toBeVisible();

	const db = openDatabase(DB);
	try {
		const row = db.$client
			.prepare(
				"select payload from audit_log where action = 'admin.stepup.success' order by seq desc limit 1"
			)
			.get() as { payload: string } | undefined;
		expect(JSON.parse(row?.payload ?? '{}')).toMatchObject({ accessEmail: EMAIL });
	} finally {
		db.$client.close();
	}
});
