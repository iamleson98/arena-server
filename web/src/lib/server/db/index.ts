import { DEFAULT_DATABASE_PATH, openDatabase, type Db } from './connection.ts';

export * as schema from './schema.ts';
export { openDatabase, type Db } from './connection.ts';

let instance: Db | undefined;

/** The process-wide database, opened on first use from `DATABASE_PATH`. */
export function db(): Db {
	instance ??= openDatabase(process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH);
	return instance;
}

export function closeDb(): void {
	instance?.$client.close();
	instance = undefined;
}
