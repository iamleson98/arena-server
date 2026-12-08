import { DEFAULT_DATABASE_PATH } from '../db/connection.ts';
import path from 'node:path';
import type { SyncConfig } from './types.ts';

/** Reads the sync settings from the environment; `SYNC_ENABLED=true` is the only switch. */
export function readSyncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig {
	const databaseDir = path.dirname(env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH);
	return {
		enabled: env.SYNC_ENABLED === 'true',
		userAgent: env.LICHESS_USER_AGENT ?? '',
		baseUrl: env.LICHESS_BASE_URL ?? 'https://lichess.org',
		teamId: env.LICHESS_TEAM_ID?.trim() || undefined,
		lockPath: env.SYNC_LOCK_PATH ?? path.join(databaseDir, 'sync.lock.db'),
		allowInsecureBaseUrl: env.NODE_ENV === 'test',
		tickMs: 1000,
		minGapMs: 250
	};
}
