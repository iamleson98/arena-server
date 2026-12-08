import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Conn } from '../../src/lib/server/sync/state.ts';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import {
	lichessSnapshot,
	season,
	seasonParticipant,
	tournament,
	tournamentResult,
	user
} from '../../src/lib/server/db/schema.ts';

export const DAY = 86_400_000;
export const T0 = Date.UTC(2026, 0, 5);
export const SEASON_ID = 's1';
export const ENDS_AT = T0 + 84 * DAY;
export const TABLE = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
/** Small field constants so ten players score at full scale and the numbers stay integers. */
export const CONFIG = { minField: 3, fieldScaleK: 10, minCountedTournaments: 2 };

export interface TestDb {
	db: Db;
	file: string;
	close(): void;
}

/** A migrated database in a temp file (the real engine, WAL and triggers included). */
export function tempDb(): TestDb {
	const dir = mkdtempSync(path.join(tmpdir(), 'standings-'));
	const file = path.join(dir, 'arena.db');
	const db = openDatabase(file);
	migrateDb(db);
	return {
		db,
		file,
		close() {
			db.$client.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

export const ids = (n: number): string[] =>
	Array.from({ length: n }, (_, i) => `u${String(i + 1).padStart(2, '0')}`);

export interface SeedOptions {
	status?: string;
	config?: Record<string, unknown>;
	users?: number;
	frozenAt?: number | null;
	reviewEndsAt?: number | null;
	startsAt?: number;
	endsAt?: number;
}

export function seedSeason(db: Db, options: SeedOptions = {}): string[] {
	const users = ids(options.users ?? 10);
	db.insert(season)
		.values({
			id: SEASON_ID,
			name: 'Season 1',
			perfs: ['blitz'],
			startsAt: options.startsAt ?? T0,
			endsAt: options.endsAt ?? ENDS_AT,
			status: options.status ?? 'live',
			frozenAt: options.frozenAt ?? null,
			reviewEndsAt: options.reviewEndsAt ?? null,
			config: { ...CONFIG, ...options.config },
			teamId: 'team',
			createdAt: T0 - DAY
		})
		.run();
	for (const id of users) {
		db.insert(user).values({ lichessId: id, username: id.toUpperCase(), createdAt: T0 }).run();
		db.insert(seasonParticipant)
			.values({ seasonId: SEASON_ID, userId: id, joinedAt: T0, status: 'active' })
			.run();
	}
	return users;
}

export interface TournamentOptions {
	kind?: string;
	startsAt: number;
	status?: string;
	finishedAt?: number | null;
	createdByPortal?: boolean;
	seasonId?: string | null;
	fieldSize?: number | null;
	perf?: string;
	bracketCap?: number | null;
}

export function addTournament(db: Conn, id: string, o: TournamentOptions): void {
	const status = o.status ?? 'finished';
	db.insert(tournament)
		.values({
			id,
			lichessId: id,
			kind: o.kind ?? 'arena',
			seasonId: o.seasonId === undefined ? SEASON_ID : o.seasonId,
			name: id,
			clock: '3+0',
			startsAt: o.startsAt,
			status,
			finishedAt:
				o.finishedAt === undefined
					? status === 'finished'
						? o.startsAt + 2 * 3_600_000
						: null
					: o.finishedAt,
			createdByPortal: o.createdByPortal ?? true,
			perf: o.perf ?? 'blitz',
			bracketCap: o.bracketCap ?? null,
			fieldSize: o.fieldSize ?? null
		})
		.run();
}

export interface ResultOptions {
	final?: boolean;
	gamesPlayed?: number | null;
	absent?: boolean;
	fetchedAt?: number;
}

/** Rows in Lichess order: `order[0]` is rank 1. */
export function addResults(
	db: Conn,
	tournamentId: string,
	order: readonly string[],
	o: ResultOptions = {}
): void {
	order.forEach((userId, i) => {
		db.insert(tournamentResult)
			.values({
				tournamentId,
				userId,
				lichessRank: i + 1,
				score: 100 - i,
				fetchedAt: o.fetchedAt ?? T0,
				final: o.final ?? true,
				gamesPlayed: o.gamesPlayed === undefined ? 5 : o.gamesPlayed,
				absent: o.absent ?? false
			})
			.run();
	});
}

/** Marks the latest authoritative sync of a tournament (the lifecycle guard reads it). */
export function addFinalSnapshot(db: Conn, tournamentId: string, fetchedAt: number): void {
	db.insert(lichessSnapshot)
		.values({
			id: crypto.randomUUID(),
			kind: 'tournament_final',
			refId: tournamentId,
			payloadHash: `h-${tournamentId}-${fetchedAt}`,
			body: '[]',
			fetchedAt
		})
		.run();
}

/** Deterministic shuffle (LCG), so tests are reproducible without a random source. */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
	const out = [...items];
	let s = seed;
	for (let i = out.length - 1; i > 0; i--) {
		s = (s * 1103515245 + 12345) & 0x7fffffff;
		const j = s % (i + 1);
		[out[i], out[j]] = [out[j]!, out[i]!];
	}
	return out;
}

/** Five finished, finalised arenas a week apart in the last two months, in shuffled rank order. */
export function seedRace(db: Db, users: readonly string[], count = 5): string[] {
	const tids: string[] = [];
	for (let i = 0; i < count; i++) {
		const id = `t${i + 1}`;
		const startsAt = T0 + (49 + i * 7) * DAY;
		addTournament(db, id, { startsAt });
		addResults(db, id, shuffled(users, i + 7));
		addFinalSnapshot(db, id, startsAt + 3 * 3_600_000);
		tids.push(id);
	}
	return tids;
}
