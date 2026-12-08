import { expect } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { recomputeSeason, refreshLive } from '../../src/lib/server/standings/recompute.ts';
import {
	DAY,
	SEASON_ID,
	T0,
	addResults,
	addTournament,
	seedRace,
	seedSeason,
	shuffled,
	type TestDb
} from '../standings/world.ts';

export { DAY, SEASON_ID, T0 };
/** A moment late in the season: five finished tournaments behind, the season still live. */
export const NOW = T0 + 80 * DAY;

export interface World {
	users: string[];
}

/** A live season of `n` players, five finalised arenas, official standings computed. */
export function liveWorld(
	t: TestDb,
	n = 10,
	options: Parameters<typeof seedSeason>[1] = {}
): World {
	const users = seedSeason(t.db, { users: n, ...options });
	seedRace(t.db, users);
	const bandOf = (i: number) => (i < n / 2 ? '1600-1999' : '1200-1599');
	users.forEach((id, i) =>
		t.db.$client
			.prepare('UPDATE season_participant SET band = ? WHERE user_id = ?')
			.run(bandOf(i), id)
	);
	expect(recomputeSeason(t.db, SEASON_ID, NOW - DAY).ok).toBe(true);
	return { users };
}

/** One running arena with live results in a shuffled order, then the live projection. */
export function addRunning(db: Db, users: readonly string[], seed = 5): void {
	addTournament(db, 'run1', { startsAt: NOW - 3_600_000, status: 'started' });
	addResults(db, 'run1', shuffled(users, seed), { final: false, fetchedAt: NOW - 1000 });
	refreshLive(db, SEASON_ID, NOW);
}

/** `JSON.parse(JSON.stringify(x))` must give back exactly `x`: no undefined, NaN, Date or Map. */
export const expectJsonSafe = (model: unknown): void => {
	expect(JSON.parse(JSON.stringify(model))).toStrictEqual(model);
};
