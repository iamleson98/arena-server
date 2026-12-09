import { performance } from 'node:perf_hooks';
import type { PerfCode } from '../../src/lib/server/arena/types.ts';
import { getMirroredGame, getPlayer } from '../../src/lib/server/portal/index.ts';
import { OPENINGS, addMirrorGame, addRating } from '../../tests/portal/mirror-world.ts';
import { insertUser, nameOf, tempDb } from '../../tests/standings/world.ts';

/**
 * The profile and replay read models over a large mirror (docs/portal/CAPACITY.md, "Mirror
 * pages"): `users` players, `games` archived games, ten heavy players in one game of ten. Times
 * `getPlayer` (first page and one keyset page down) and `getMirroredGame` on random keys, then
 * prints p50/p95/p99 per load. Run with the production runtime: `node scripts/perf/mirror-loads.ts`
 * (or `bun scripts/perf/mirror-loads.ts`).
 *
 * Arguments: users (default 5000), games (default 100000), samples per load (default 2000).
 */
const [usersArg, gamesArg, samplesArg] = process.argv.slice(2);
const USERS = Number(usersArg ?? 5_000);
const GAMES = Number(gamesArg ?? 100_000);
const SAMPLES = Number(samplesArg ?? 2_000);
const HEAVY = 10;
const NOW = Date.UTC(2026, 11, 1);

let seed = 7;
const random = (): number => {
	seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
	return seed / 2 ** 31;
};
const pick = (n: number): number => 1 + Math.floor(random() * n);
const gameId = (n: number): string => `P${String(n).padStart(7, '0')}`;

const t = tempDb();
const built = performance.now();
const elo = new Map<number, number>();
const played = new Map<number, number>();
t.db.$client.transaction(() => {
	for (let id = 1; id <= USERS; id++) insertUser(t.db, id, `perf_${nameOf(id)}`);
	for (let n = 1; n <= GAMES; n++) {
		const white = n % 10 === 0 ? pick(HEAVY) : pick(USERS);
		let black = pick(USERS);
		if (black === white) black = (white % USERS) + 1;
		const w = elo.get(white) ?? 1500;
		const b = elo.get(black) ?? 1500;
		const delta = Math.round((random() - 0.5) * 20);
		addMirrorGame(t.db, {
			id: gameId(n),
			seq: n,
			white,
			black,
			perf: (2 + (n % 3)) as PerfCode,
			endMs: NOW - (GAMES - n) * 30_000,
			result: delta > 0 ? '1-0' : delta < 0 ? '0-1' : '1/2-1/2',
			moves: OPENINGS[n % OPENINGS.length],
			rating: { w: [w, delta], b: [b, -delta] }
		});
		elo.set(white, w + delta);
		elo.set(black, b - delta);
		for (const user of [white, black]) played.set(user, (played.get(user) ?? 0) + 1);
	}
	for (const [user, games] of played) addRating(t.db, user, 3, elo.get(user)!, games, NOW);
})();
t.db.$client.exec('ANALYZE');
const buildS = (performance.now() - built) / 1000;

function measure(run: () => void): { p50: number; p95: number; p99: number } {
	const times: number[] = [];
	for (let i = 0; i < SAMPLES; i++) {
		const start = performance.now();
		run();
		times.push(performance.now() - start);
	}
	times.sort((a, b) => a - b);
	const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))]!;
	return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

const profile = (name: string, before?: string) => {
	const found = getPlayer(t.db, name, { before }, NOW);
	if (found.kind !== 'found') throw new Error(`${name}: ${found.kind}`);
	return found.player;
};
const results = {
	'getPlayer, first page (random player)': measure(() => profile(`perf_${nameOf(pick(USERS))}`)),
	'getPlayer, first page (heavy player)': measure(() => profile(`perf_${nameOf(pick(HEAVY))}`)),
	'getPlayer, second page (heavy player)': (() => {
		const cursors = Array.from({ length: HEAVY }, (_, i) => {
			const name = `perf_${nameOf(i + 1)}`;
			return { name, before: profile(name).nextBefore! };
		});
		return measure(() => {
			const c = cursors[pick(HEAVY) - 1]!;
			profile(c.name, c.before);
		});
	})(),
	'getMirroredGame (random game)': measure(() => {
		if (!getMirroredGame(t.db, gameId(pick(GAMES)))) throw new Error('missing game');
	})
};
t.close();

const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
const heavyGames = Array.from({ length: HEAVY }, (_, i) => played.get(i + 1) ?? 0);
console.log(
	`${runtime}: ${USERS} users, ${GAMES} games (heavy players ${Math.min(...heavyGames)}-${Math.max(...heavyGames)} games), built in ${buildS.toFixed(1)} s, ${SAMPLES} samples per load`
);
for (const [name, r] of Object.entries(results)) {
	console.log(
		`${name}: p50 ${r.p50.toFixed(2)} ms, p95 ${r.p95.toFixed(2)} ms, p99 ${r.p99.toFixed(2)} ms`
	);
}
