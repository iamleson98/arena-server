import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import type { Db } from './connection.ts';

/** Applies every pending migration from `web/drizzle`; safe to run twice. */
export function migrateDb(database: Db, migrationsFolder = './drizzle'): void {
	migrate(database, { migrationsFolder });
}
