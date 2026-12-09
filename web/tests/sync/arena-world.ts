import { vi } from 'vitest';
import type { ArenaClient } from '../../src/lib/server/arena/client.ts';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import type { JobContext, SyncConfig } from '../../src/lib/server/sync/types.ts';
import { apiError, fakeClient, feedPage, json, type Call } from '../arena/fixtures.ts';

export const T0 = Date.UTC(2026, 11, 9, 12);

/**
 * A fake arena behind a real client and lane: the feed serves `games` (wire JSON, in `seq`
 * order) like `rest.rs` does, ratings and leaderboards come from maps. `override` answers a call
 * first when it returns a response (errors, hooks run during a fetch).
 */
export class FakeArena {
	games: Array<Record<string, unknown> & { seq: number }> = [];
	ratings = new Map<string, Record<string, unknown>>();
	boards = new Map<string, Record<string, unknown>>();
	override: ((call: Call) => Response | undefined | Promise<Response | undefined>) | undefined;
	readonly client: ArenaClient;
	readonly calls: Call[];

	constructor(laneOptions: { retries?: number } = {}) {
		const { client, calls } = fakeClient((call) => this.#answer(call), laneOptions);
		this.client = client;
		this.calls = calls;
	}

	async #answer(call: Call): Promise<Response> {
		const early = await this.override?.(call);
		if (early) return early;
		if (call.path === '/api/v1/feed') {
			const after = Number(call.query.after_seq ?? 0);
			const limit = Number(call.query.limit ?? 50);
			const page = this.games.filter((g) => g.seq > after).slice(0, limit);
			return json(200, feedPage(page, page.at(-1)?.seq ?? after));
		}
		const rating = /^\/api\/v1\/users\/(\d+)\/rating\/(\d)$/.exec(call.path);
		if (rating) {
			const row = this.ratings.get(`${rating[1]}:${rating[2]}`);
			return row ? json(200, row) : apiError(404, 'not-found');
		}
		const archived = /^\/api\/v1\/games\/([0-9A-Za-z]{8})$/.exec(call.path);
		if (archived) {
			const found = this.games.find((g) => g.id === archived[1]);
			return found ? json(200, found) : apiError(404, 'not-found');
		}
		const board = /^\/api\/v1\/leaderboard\/(\d)$/.exec(call.path);
		if (board) {
			const body = this.boards.get(board[1]);
			return body ? json(200, body) : apiError(503, 'busy');
		}
		return apiError(404, 'not-found');
	}

	gameCalls(): Call[] {
		return this.calls.filter((c) => c.path.startsWith('/api/v1/games/'));
	}

	feedCalls(): Call[] {
		return this.calls.filter((c) => c.path === '/api/v1/feed');
	}
}

export function testDb(): Db {
	const db = openDatabase(':memory:');
	migrateDb(db);
	return db;
}

/** Fake `Date` and timeouts; `setImmediate` stays real so `yieldToLoop` runs. */
export function useFakeClock(): void {
	vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
}

export function jobContext(db: Db, signal = new AbortController().signal): JobContext {
	return { db, config: {} as SyncConfig, now: () => Date.now(), signal };
}

export const ratingRow = (user: number, perf: number, rating: number, games = 1) => ({
	user: String(user),
	perf,
	perf_name: 'blitz',
	rating,
	rd: 120,
	provisional: games < 10,
	games,
	last_ms: T0
});
