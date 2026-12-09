import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { FEED_SEQ_KEY } from '../../src/lib/server/arena/types.ts';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { loopDelay } from '../../src/lib/server/http/loop-delay.ts';
import { createArenaFeedJob, FEED_CHUNK } from '../../src/lib/server/sync/jobs/arena-feed.ts';
import { getState } from '../../src/lib/server/sync/state.ts';
import { gameJson } from '../arena/fixtures.ts';
import { FakeArena, jobContext } from './arena-world.ts';

// Backfill of the arena feed from seq 0 (docs/portal/CAPACITY.md, "Arena feed backfill"): 10 000
// archived games of 40 plies, served by the fake arena in pages of 200 with `moves=1`, parsed and
// written by the real job into a file database. Measures games per second, the p99 of the chunk
// transaction (`FEED_CHUNK` games, one synchronous step) and the event-loop delay p99 through
// `loop-delay.ts`.
// Real clocks: runs alone through `bun run test:perf`.
const GAMES = 10_000;
const PLIES = 40;
const BUDGET_MS = 50;

const MOVES = Array.from({ length: PLIES / 4 }, () => 'g1f3 g8f6 f3g1 f6g8').join(' ');
const CLOCKS = Array.from({ length: PLIES }, (_, i) => 18_000 - i * 50);

let db: Db;
let close: () => void;
let arena: FakeArena;

beforeAll(() => {
	({ db, close } = fileDb());
	arena = new FakeArena();
	arena.games = Array.from({ length: GAMES }, (_, i) =>
		gameJson(i + 1, {
			w: String((i % 500) + 1),
			b: String(((i + 7) % 500) + 501),
			plies: PLIES,
			moves: MOVES,
			clk: CLOCKS
		})
	);
});
afterAll(() => close());

/** A WAL database in a temp directory, with the production pragmas (`openDatabase`). */
function fileDb(): { db: Db; close: () => void } {
	const dir = mkdtempSync(path.join(tmpdir(), 'arena-feed-perf-'));
	const database = openDatabase(path.join(dir, 'perf.db'));
	migrateDb(database);
	return {
		db: database,
		close: () => {
			database.$client.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

const percentile = (values: number[], p: number) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

describe('arena feed backfill', () => {
	it(`mirrors ${GAMES} games with every chunk transaction under ${BUDGET_MS} ms (p99)`, async () => {
		const chunkMs: number[] = [];
		const transaction = db.transaction.bind(db);
		db.transaction = ((work: Parameters<Db['transaction']>[0]) => {
			const started = performance.now();
			try {
				return transaction(work);
			} finally {
				chunkMs.push(performance.now() - started);
			}
		}) as Db['transaction'];
		const job = createArenaFeedJob(() => arena.client);
		loopDelay();
		const started = performance.now();
		let runs = 0;
		while (getState(db, FEED_SEQ_KEY) !== String(GAMES)) {
			await job.run(jobContext(db));
			runs++;
		}
		const totalMs = performance.now() - started;
		const delay = loopDelay();
		const gamesPerS = Math.round(GAMES / (totalMs / 1000));
		const p99 = percentile(chunkMs, 99);
		console.log(
			`arena feed backfill: ${GAMES} games in ${totalMs.toFixed(0)} ms (${gamesPerS} games/s, ` +
				`${runs} runs, ${chunkMs.length} chunks); chunk transaction p50 ` +
				`${percentile(chunkMs, 50).toFixed(1)} ms, p99 ${p99.toFixed(1)} ms, max ` +
				`${Math.max(...chunkMs).toFixed(1)} ms; event-loop delay p99 ${delay.p99Ms} ms, max ${delay.maxMs} ms`
		);
		expect(chunkMs).toHaveLength(GAMES / FEED_CHUNK);
		expect(p99).toBeLessThan(BUDGET_MS);
	}, 120_000);
});
