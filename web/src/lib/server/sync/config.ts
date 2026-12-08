import { DEFAULT_DATABASE_PATH } from '../db/connection.ts';
import path from 'node:path';
import type { SyncConfig } from './types.ts';

/** Reads the sync settings from the environment; `SYNC_ENABLED=true` is the only switch. */
export function readSyncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig {
	const databaseDir = path.dirname(env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH);
	return {
		enabled: env.SYNC_ENABLED === 'true',
		lockPath: env.SYNC_LOCK_PATH ?? path.join(databaseDir, 'sync.lock.db'),
		tickMs: 1000
	};
}
