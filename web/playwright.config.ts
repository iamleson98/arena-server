import { defineConfig, devices } from '@playwright/test';

// E2E runs against the production build served by adapter-node (`node build`), the same
// artefact that ships; the database lives in a throwaway file.
const PORT = 4173;

export default defineConfig({
	testDir: '.',
	testMatch: ['e2e/**/*.spec.ts', 'tests/e2e/**/*.spec.ts'],
	testIgnore: ['**/vendor/**', '**/node_modules/**'],
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 2 : 0,
	reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
	use: {
		baseURL: `http://127.0.0.1:${PORT}`,
		trace: 'on-first-retry',
		locale: 'vi-VN',
		timezoneId: 'Asia/Ho_Chi_Minh'
	},
	// PLAYWRIGHT_CHANNEL=chrome runs the installed Chrome instead of Playwright's own build
	projects: [
		{
			name: 'chromium',
			use: {
				...devices['Desktop Chrome'],
				...(process.env.PLAYWRIGHT_CHANNEL
					? { channel: process.env.PLAYWRIGHT_CHANNEL }
					: {})
			}
		}
	],
	webServer: {
		// The demo database (scripts/seed-demo.ts) is seeded fresh on every start: a live season,
		// sponsors and sessions with known dev tokens (data/demo-cookies.json).
		command: 'bun run build && bun run seed:demo && node build',
		env: {
			HOST: '127.0.0.1',
			PORT: String(PORT),
			ORIGIN: `http://127.0.0.1:${PORT}`,
			DATABASE_PATH: './data/e2e.db',
			AUTH_INSECURE_DEV_COOKIES: 'true',
			MAIL_OUTBOX_DIR: './data/e2e-outbox',
			ADMIN_USER_IDS: '1',
			ADMIN_SECRET_KEY: 'ZGVtby1hZG1pbi1zZWNyZXQta2V5LTMyLWJ5dGVzISE='
		},
		url: `http://127.0.0.1:${PORT}/healthz`,
		reuseExistingServer: !process.env.CI,
		timeout: 120_000
	}
});
