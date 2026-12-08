import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import {
	auditLog,
	rulesVersion,
	season,
	seasonParticipant,
	teamMember,
	tournament,
	user
} from '../../src/lib/server/db/schema.ts';

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
export const SEASON_ID = 'season-1';
export const TEAM = 'team-one';

export function newDb(): Db {
	const db = openDatabase(':memory:');
	migrateDb(db);
	return db;
}

export interface UserSeed {
	createdAtLichess: number | null;
	ratings: Record<string, unknown> | null;
	lastProfileSyncAt: number | null;
	disabled: boolean;
	tosViolation: boolean;
}

/** A healthy, freshly mirrored account: 100 days old, 120 rated games, blitz 1500 (peak 1650). */
export function addUser(db: Db, id: string, over: Partial<UserSeed> = {}): void {
	const seed: UserSeed = {
		createdAtLichess: NOW - 100 * DAY,
		ratings: { blitz: 1500, 'peak90.blitz': 1650, ratedGames: 120 },
		lastProfileSyncAt: NOW - HOUR,
		disabled: false,
		tosViolation: false,
		...over
	};
	db.insert(user)
		.values({
			lichessId: id,
			username: id.toUpperCase(),
			createdAtLichess: seed.createdAtLichess,
			disabled: seed.disabled,
			tosViolation: seed.tosViolation,
			lastProfileSyncAt: seed.lastProfileSyncAt,
			ratings: seed.ratings,
			ratingsSyncedAt: seed.lastProfileSyncAt,
			createdAt: NOW - 200 * DAY
		})
		.run();
}

export function addSeason(db: Db, over: Partial<typeof season.$inferInsert> = {}): string {
	const id = over.id ?? SEASON_ID;
	db.insert(season)
		.values({
			id,
			name: 'Season 1',
			perfs: ['blitz'],
			startsAt: NOW - 10 * DAY,
			endsAt: NOW + 60 * DAY,
			status: 'live',
			config: {},
			teamId: TEAM,
			registration: 'open',
			createdAt: NOW - 20 * DAY,
			...over
		})
		.run();
	return id;
}

export function addRules(
	db: Db,
	version: string,
	over: Partial<typeof rulesVersion.$inferInsert> = {}
): void {
	db.insert(rulesVersion)
		.values({
			version,
			textVi: 'Điều lệ',
			textEn: 'Rules',
			changelog: '',
			effectiveAt: NOW - 30 * DAY,
			material: false,
			...over
		})
		.run();
}

export function addParticipant(
	db: Db,
	userId: string,
	status = 'active',
	seasonId = SEASON_ID
): void {
	db.insert(seasonParticipant)
		.values({ seasonId, userId, joinedAt: NOW - DAY, status })
		.run();
}

export const addTeamMember = (db: Db, userId: string, teamId = TEAM): void => {
	db.insert(teamMember)
		.values({ teamId, userId, joinedAt: NOW - DAY, lastSeenAt: NOW })
		.run();
};

export function addTournament(
	db: Db,
	id: string,
	over: Partial<typeof tournament.$inferInsert> = {}
): void {
	db.insert(tournament)
		.values({
			id,
			lichessId: id,
			kind: 'arena',
			seasonId: SEASON_ID,
			name: id,
			clock: '5+0',
			startsAt: NOW + DAY,
			status: 'created',
			createdByPortal: true,
			...over
		})
		.run();
}

export const auditActions = (db: Db): string[] =>
	db
		.select()
		.from(auditLog)
		.all()
		.map((row) => row.action);

/** Every row of every table as text: used to prove a secret is stored nowhere. */
export function dumpAll(db: Db): string {
	const tables = db.$client
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
		.all() as { name: string }[];
	return tables
		.map(({ name }) => JSON.stringify(db.$client.prepare(`SELECT * FROM "${name}"`).all()))
		.join('\n');
}
