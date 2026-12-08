import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import * as schema from './schema.ts';

// better-sqlite3 is the driver: Node 26 has a prebuilt binary and the app runs under Node
// (adapter-node). It is synchronous, so every request or job step stays short.

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

const BUSY_TIMEOUT_MS = 5000;
/** Page cache per connection: 32 MB (negative = KiB). */
const CACHE_SIZE_KIB = 32_000;
/** Reads through a 128 MB memory map instead of read() calls. */
const MMAP_BYTES = 134_217_728;
/** The WAL file is truncated back to 64 MB after a checkpoint. */
const JOURNAL_LIMIT_BYTES = 67_108_864;
export const DEFAULT_DATABASE_PATH = './data/arena.db';

/** Opens a database file (or ':memory:') with the production pragmas. */
export function openDatabase(file: string): Db {
	if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
	const sqlite = new Database(file);
	sqlite.pragma('journal_mode = WAL');
	sqlite.pragma('synchronous = NORMAL');
	sqlite.pragma('foreign_keys = ON');
	sqlite.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
	sqlite.pragma(`cache_size = -${CACHE_SIZE_KIB}`);
	sqlite.pragma('temp_store = MEMORY');
	sqlite.pragma(`mmap_size = ${MMAP_BYTES}`);
	sqlite.pragma(`journal_size_limit = ${JOURNAL_LIMIT_BYTES}`);
	return drizzle({ client: sqlite, schema, casing: 'snake_case' });
}
