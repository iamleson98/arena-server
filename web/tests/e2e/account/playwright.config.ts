import { defineConfig, devices } from '@playwright/test';

// The account specs on their own server and database, for runs while other specs or developers use
// the default port: `bunx playwright test -c tests/e2e/account/playwright.config.ts`. The server
// serves a COPY of the build (`data/build-account`, made by the first command), so a rebuild by
// someone else cannot pull files from under it.
const PORT = 4176;
const DB = './data/e2e-account.db';

export default defineConfig({
	testDir: '.',
	testMatch: '*.spec.ts',
	outputDir: '../../../data/test-results-account',
	fullyParallel: false,
	workers: 1,
	reporter: 'list',
	use: {
		baseURL: `http://127.0.0.1:${PORT}`,
		locale: 'vi-VN',
		timezoneId: 'Asia/Ho_Chi_Minh'
	},
	projects: [
		{
			name: 'mobile-375',
			use: {
				...devices['Desktop Chrome'],
				viewport: { width: 375, height: 812 },
				hasTouch: true
			}
		},
		{
			name: 'desktop-1280',
			use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } }
		}
	],
	webServer: {
		command:
			'bun run build && rm -rf data/build-account && cp -r build data/build-account && bun run seed:demo && node data/build-account',
		cwd: '../../..',
		env: {
			HOST: '127.0.0.1',
			PORT: String(PORT),
			ORIGIN: `http://127.0.0.1:${PORT}`,
			DATABASE_PATH: DB,
			E2E_DB: DB,
			AUTH_INSECURE_DEV_COOKIES: 'true',
			ADMIN_LICHESS_IDS: 'demo_admin',
			ADMIN_SECRET_KEY: 'ZGVtby1hZG1pbi1zZWNyZXQta2V5LTMyLWJ5dGVzISE='
		},
		url: `http://127.0.0.1:${PORT}/healthz`,
		reuseExistingServer: false,
		timeout: 240_000
	}
});
