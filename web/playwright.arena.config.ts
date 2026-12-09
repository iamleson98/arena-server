import { existsSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Play end to end against the REAL arena-server binary (scripts/arena-dev.ts, fresh database)
// and the portal's dev server (it proxies `/__arena` to arena's TLS port; `POST /api/play/ticket`
// signs tickets with the key arena-dev.ts registers in arena's keyring; the sync engine mirrors
// arena's archive over `/api/v1` with the API key arena-dev.ts writes). The specs sign players in
// with sessions they write to the portal database. Without the binary the tests skip and say how
// to build it.
const PORT = 4183;
const ARENA_PORT = 4190;
const ARENA_DIR = 'data/arena-e2e';
/** The portal database of the arena e2e: the specs add their own verified players to it. */
export const ARENA_E2E_DB = './data/e2e-arena.db';
export const ARENA_BINARY = path.resolve(
	process.env.ARENA_SERVER_DIR ?? path.join(import.meta.dirname, '..'),
	'target/release/arena'
);
const built = existsSync(ARENA_BINARY);

export default defineConfig({
	testDir: 'e2e-arena',
	fullyParallel: false,
	workers: 1,
	forbidOnly: !!process.env.CI,
	reporter: process.env.CI ? [['github']] : 'list',
	timeout: 90_000,
	use: {
		baseURL: `http://127.0.0.1:${PORT}`,
		trace: 'retain-on-failure',
		locale: 'vi-VN',
		timezoneId: 'Asia/Ho_Chi_Minh'
	},
	// PLAYWRIGHT_CHANNEL=chrome runs the installed Chrome instead of Playwright's own build
	projects: [
		{
			name: 'chromium',
			use: {
				...devices['Pixel 7'],
				...(process.env.PLAYWRIGHT_CHANNEL
					? { channel: process.env.PLAYWRIGHT_CHANNEL }
					: {})
			}
		}
	],
	webServer: built
		? [
				{
					command: `node scripts/arena-dev.ts --fresh --port ${ARENA_PORT} --dir ${ARENA_DIR} --origin http://127.0.0.1:${PORT}`,
					url: `http://127.0.0.1:${ARENA_PORT + 1}/healthz`,
					reuseExistingServer: !process.env.CI,
					timeout: 60_000
				},
				{
					// a fresh portal database next to the fresh arena: a mirror of an earlier run's arena
					// would meet a restarted feed, and its fence would rightly stop the sync
					command: `rm -f ${ARENA_E2E_DB} ${ARENA_E2E_DB}-wal ${ARENA_E2E_DB}-shm && node scripts/migrate.ts && vite dev --port ${PORT} --strictPort --host 127.0.0.1`,
					env: {
						HOST: '127.0.0.1',
						ORIGIN: `http://127.0.0.1:${PORT}`,
						DATABASE_PATH: ARENA_E2E_DB,
						AUTH_INSECURE_DEV_COOKIES: 'true',
						PUBLIC_ARENA_URL: '/__arena',
						ARENA_DEV_PROXY: `https://127.0.0.1:${ARENA_PORT}`,
						ARENA_TICKET_KID: 'portal-dev',
						ARENA_TICKET_KEY_FILE: `${ARENA_DIR}/ticket-ed25519.pem`,
						DEVICE_HASH_KEY_FILE: `${ARENA_DIR}/device-hash.key`,
						// the sync jobs mirror arena's feed, ratings and leaderboards over /api/v1
						ARENA_API_URL: `http://127.0.0.1:${ARENA_PORT + 1}`,
						ARENA_API_KEY_FILE: `${ARENA_DIR}/api.key`,
						SYNC_ENABLED: 'true',
						SYNC_LOCK_PATH: './data/e2e-arena-sync.lock.db'
					},
					url: `http://127.0.0.1:${PORT}/healthz`,
					reuseExistingServer: !process.env.CI,
					timeout: 120_000
				}
			]
		: undefined
});
