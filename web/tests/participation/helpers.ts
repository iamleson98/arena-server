import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import {
	auditLog,
	rulesVersion,
	season,
	seasonParticipant,
	tournament,
	user
} from '../../src/lib/server/db/schema.ts';
import { nameKey } from '../../src/lib/schemas/profile.ts';

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
export const SEASON_ID = 'season-1';

export function newDb(): Db {
	const db = openDatabase(':memory:');
	migrateDb(db);
	return db;
}

export interface UserSeed {
	name: string;
	disabled: boolean;
	rulesVersion: string | null;
}

/** The display name of user `id` unless a test picks one: `P1`, `P2`... */
export const nameOf = (id: number): string => `P${id}`;

/** A signed-up account (accepted the rules 200 days ago), named `P<id>` unless given a name. */
export function addUser(db: Db, id: number, over: Partial<UserSeed> = {}): void {
	const seed: UserSeed = { name: nameOf(id), disabled: false, rulesVersion: null, ...over };
	db.insert(user)
		.values({
			id,
			displayName: seed.name,
			nameKey: nameKey(seed.name),
			birthDate: '2000-01-01',
			rulesVersion: seed.rulesVersion,
			rulesAcceptedAt: NOW - 200 * DAY,
			disabled: seed.disabled,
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
	userId: number,
	status = 'active',
	seasonId = SEASON_ID
): void {
	db.insert(seasonParticipant)
		.values({ seasonId, userId, joinedAt: NOW - DAY, status })
		.run();
}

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
