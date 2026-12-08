import type { Db } from '../db/connection.ts';

// Small in-process caches for the public reads every visitor repeats (home, standings page 1, the
// live endpoint). Bounded (least recently used out first), per database, keyed by what the value
// depends on (`computed_at` columns) and optionally aged out by a TTL. Values are shared between
// requests: callers never mutate them, and time-dependent fields (`serverNow`, ages) stay outside.

export const MEMO_MAX_ENTRIES = 200;

interface Entry<V> {
	value: V;
	at: number;
}

/** A Map in insertion order used as an LRU: a hit moves the key to the end, a full map drops the first. */
export class Lru<V> {
	readonly #max: number;
	readonly #entries = new Map<string, Entry<V>>();

	constructor(max: number = MEMO_MAX_ENTRIES) {
		this.#max = max;
	}

	get size(): number {
		return this.#entries.size;
	}

	get(key: string): Entry<V> | undefined {
		const entry = this.#entries.get(key);
		if (entry === undefined) return undefined;
		this.#entries.delete(key);
		this.#entries.set(key, entry);
		return entry;
	}

	set(key: string, value: V, at: number): void {
		this.#entries.delete(key);
		this.#entries.set(key, { value, at });
		if (this.#entries.size > this.#max) {
			const oldest = this.#entries.keys().next();
			if (!oldest.done) this.#entries.delete(oldest.value);
		}
	}
}

const spaces = new WeakMap<Db, Map<string, Lru<unknown>>>();

function lruOf<V>(db: Db, space: string): Lru<V> {
	let byName = spaces.get(db);
	if (!byName) {
		byName = new Map();
		spaces.set(db, byName);
	}
	let lru = byName.get(space);
	if (!lru) {
		lru = new Lru<unknown>();
		byName.set(space, lru);
	}
	return lru as Lru<V>;
}

export interface MemoOptions {
	/** Request time; needed with `ttlMs`. */
	now?: number;
	/** Age after which the value is rebuilt even if the key still matches. */
	ttlMs?: number;
}

/**
 * The value cached under `space`/`key` for this database, built by `build` on a miss. With a TTL
 * an entry older than `ttlMs` (or from the future: a clock step back) is rebuilt.
 */
export function memo<V>(
	db: Db,
	space: string,
	key: string,
	build: () => V,
	options: MemoOptions = {}
): V {
	const lru = lruOf<V>(db, space);
	const now = options.now ?? 0;
	const hit = lru.get(key);
	if (hit && (options.ttlMs === undefined || (now >= hit.at && now - hit.at < options.ttlMs))) {
		return hit.value;
	}
	const value = build();
	lru.set(key, value, now);
	return value;
}
