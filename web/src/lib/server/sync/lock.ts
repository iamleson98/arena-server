import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export class LockHeldError extends Error {
	constructor(lockPath: string) {
		super(`another sync instance holds ${lockPath}`);
		this.name = 'LockHeldError';
	}
}

/**
 * Process lock (D-24) held by the kernel: a dedicated SQLite file opened in exclusive locking
 * mode with an open `BEGIN EXCLUSIVE` transaction for the life of the process. SQLite takes an
 * OS file lock that the kernel drops when the holder exits or is killed, so there is no pid
 * bookkeeping and no stale lock to take over. A second holder gets `LockHeldError` at once
 * (busy_timeout 0).
 */
export class SyncLock {
	readonly #database: Database.Database;
	#held = true;

	private constructor(database: Database.Database) {
		this.#database = database;
	}

	static acquire(lockPath: string): SyncLock {
		mkdirSync(path.dirname(path.resolve(lockPath)), { recursive: true });
		const database = new Database(lockPath);
		try {
			database.pragma('busy_timeout = 0');
			database.pragma('locking_mode = EXCLUSIVE');
			database.exec('BEGIN EXCLUSIVE');
			return new SyncLock(database);
		} catch (error) {
			database.close();
			if ((error as { code?: string }).code === 'SQLITE_BUSY')
				throw new LockHeldError(lockPath);
			throw error;
		}
	}

	release(): void {
		if (!this.#held) return;
		this.#held = false;
		try {
			this.#database.exec('ROLLBACK');
		} finally {
			this.#database.close();
		}
	}
}
