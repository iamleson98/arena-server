import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyDueTransitions } from '../../src/lib/server/standings/clock.ts';
import { liveStandingsResponse } from '../../src/lib/server/standings/api.ts';
import { loadSeason } from '../../src/lib/server/standings/loader.ts';
import {
	persistStandings,
	projectLive,
	recomputeSeason,
	scoreLoaded
} from '../../src/lib/server/standings/recompute.ts';
import { storeLive } from '../../src/lib/server/standings/writer.ts';
import {
	DAY,
	ENDS_AT,
	SEASON_ID,
	T0,
	addFinalSnapshot,
	addResults,
	addTournament,
	seedSeason,
	shuffled,
	tempDb,
	type TestDb
} from './world.ts';

// Longest synchronous step of the standings path on a season of 600 players and 16 tournaments
// (9 600 result rows). Runs alone through `bun run test:perf`: parallel suites make timing flaky.
// The ceiling holds on a loaded CI box; typical figures are printed and are far below it.
const BUDGET_MS = 100;
const PLAYERS = 600;
const TOURNAMENTS = 16;

let t: TestDb;
let users: number[];

beforeAll(() => {
	t = tempDb();
	users = seedSeason(t.db, { users: PLAYERS, config: { fieldScaleK: 30, minField: 8 } });
	t.db.transaction((tx) => {
		for (let i = 0; i < TOURNAMENTS; i++) {
			const id = `t${i + 1}`;
			const startsAt = T0 + (7 + i * 5) * DAY;
			addTournament(tx, id, { startsAt });
			addResults(tx, id, shuffled(users, i + 3));
			addFinalSnapshot(tx, id, startsAt + 3 * 3_600_000);
		}
		addTournament(tx, 'running', { startsAt: T0 + 80 * DAY, status: 'started' });
		addResults(tx, 'running', shuffled(users, 99), { final: false });
	});
});
afterAll(() => t.close());

function time<T>(label: string, work: () => T): { value: T; ms: number } {
	const started = performance.now();
	const value = work();
	const ms = performance.now() - started;
	console.log(`standings perf: ${label} ${ms.toFixed(1)} ms`);
	return { value, ms };
}

describe('standings step durations', () => {
	it('keeps each synchronous step of the jobs under the budget', () => {
		const loaded = time('recompute: load from the mirror', () => loadSeason(t.db, SEASON_ID)!);
		const scored = time('recompute: score (pure)', () => scoreLoaded(loaded.value));
		expect(scored.value.ok && scored.value.value.rows.length).toBe(PLAYERS);
		const standings = scored.value.ok ? scored.value.value : undefined;
		const write = time('recompute: replace season_standing (one tx)', () =>
			t.db.transaction((tx) => persistStandings(tx, loaded.value, standings!, T0))
		);
		const project = time('live: project', () => projectLive(t.db, loaded.value, T0 + 81 * DAY));
		const store = time('live: write season_live', () => storeLive(t.db, project.value!));
		const endpoint = time('GET /api/live/standings', () =>
			liveStandingsResponse(t.db, new URL('https://x.test/?limit=50'), null, T0 + 81 * DAY)
		);
		const clock = time('season_clock tick (closing season)', () => {
			t.db.$client.prepare("UPDATE season SET status = 'closing'").run();
			return applyDueTransitions(t.db, ENDS_AT - 1);
		});
		time('recompute, all steps in one tx (not what the job does)', () =>
			t.db.transaction((tx) => recomputeSeason(tx, SEASON_ID, T0))
		);
		for (const step of [loaded, scored, write, project, store, endpoint, clock]) {
			expect(step.ms).toBeLessThan(BUDGET_MS);
		}
	});
});
