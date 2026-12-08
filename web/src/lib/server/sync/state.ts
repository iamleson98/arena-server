import { eq, like, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { syncState } from '../db/schema.ts';

/** A database or an open transaction: both expose the query builders the jobs use. */
export type Conn = Pick<Db, 'select' | 'selectDistinct' | 'insert' | 'update' | 'delete'>;

export function getState(conn: Conn, key: string): string | undefined {
	return conn.select().from(syncState).where(eq(syncState.key, key)).get()?.value;
}

export function getJson<T>(conn: Conn, key: string): T | undefined {
	const value = getState(conn, key);
	if (value === undefined) return undefined;
	try {
		return JSON.parse(value) as T;
	} catch {
		return undefined;
	}
}

export function setState(conn: Conn, key: string, value: string, now: number): void {
	conn.insert(syncState)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: syncState.key, set: { value, updatedAt: now } })
		.run();
}

export function setJson(conn: Conn, key: string, value: unknown, now: number): void {
	setState(conn, key, JSON.stringify(value), now);
}

export function deleteState(conn: Conn, key: string): void {
	conn.delete(syncState).where(eq(syncState.key, key)).run();
}

/** Every `sync_state` row whose key starts with `prefix` (underscore and percent are escaped). */
export function listState(conn: Conn, prefix: string): { key: string; value: string }[] {
	const escaped = prefix.replace(/[\\%_]/g, (c) => `\\${c}`);
	return conn
		.select({ key: syncState.key, value: syncState.value })
		.from(syncState)
		.where(like(syncState.key, sql`${escaped + '%'} ESCAPE '\\'`))
		.all();
}
