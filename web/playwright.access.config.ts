import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';
import {
	AUD,
	DB,
	EMAIL,
	KEY_FILE,
	ORIGIN,
	PORT,
	TEAM
} from './tests/e2e/admin-stepup/access/constants.ts';

// The admin console with the Cloudflare Access gate ON (`bun run test:e2e:access`): a second
// build-and-serve of the same app on another port and database, whose Access certs request is
// answered by a preloaded stub that holds the public half of a throwaway key. The shared
// config (playwright.config.ts) runs the gate off, as a dev server does.

if (!existsSync(KEY_FILE)) {
	mkdirSync('data', { recursive: true });
	const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	writeFileSync(KEY_FILE, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
}

export default defineConfig({
	testDir: 'tests/e2e/admin-stepup/access',
	testMatch: '*.pw.ts',
	workers: 1,
	forbidOnly: !!process.env.CI,
	reporter: process.env.CI ? [['github']] : 'list',
	use: {
		baseURL: ORIGIN,
		trace: 'on-first-retry',
		locale: 'vi-VN',
		timezoneId: 'Asia/Ho_Chi_Minh'
	},
	projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
	webServer: {
		command:
			'bun run build && bun run seed:demo && node --import ./tests/e2e/admin-stepup/access/preload.ts build',
		env: {
			HOST: '127.0.0.1',
			PORT: String(PORT),
			ORIGIN,
			DATABASE_PATH: DB,
			AUTH_INSECURE_DEV_COOKIES: 'true',
			ADMIN_LICHESS_IDS: 'demo_admin',
			ADMIN_SECRET_KEY: 'ZGVtby1hZG1pbi1zZWNyZXQta2V5LTMyLWJ5dGVzISE=',
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_AUD: AUD,
			ADMIN_ACCESS_EMAILS: `demo_admin=${EMAIL}`,
			E2E_ACCESS_KEY_FILE: KEY_FILE
		},
		url: `${ORIGIN}/healthz`,
		reuseExistingServer: !process.env.CI,
		timeout: 180_000
	}
});
