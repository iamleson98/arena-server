import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/lib/server/db/connection.ts';
import { migrateDb } from '../src/lib/server/db/migrate.ts';

const GENESIS = '0'.repeat(64);
const EXPECTED_TABLES = [
	'account_token',
	'admin_enrol_code',
	'admin_totp',
	'announcement',
	'appeal',
	'audit_log',
	'evidence_snapshot',
	'feed_reject',
	'flag_report',
	'game',
	'game_side',
	'identity',
	'leaderboard_entry',
	'lichess_snapshot',
	'oauth_state',
	'outbox',
	'password_credential',
	'player_rating',
	'podium_watch',
	'rating_dirty',
	'rules_version',
	'season',
	'season_invite',
	'season_live',
	'season_participant',
	'season_standing',
	'session',
	'sponsor',
	'sponsor_stat',
	'sync_job',
	'sync_run',
	'sync_state',
	'tournament',
	'tournament_game',
	'tournament_result',
	'trophy',
	'user'
];

/** Users `a`, `b`, `c` of the seeds below are ids 1, 2, 3. */
const USERS = [
	[1, 'a'],
	[2, 'b'],
	[3, 'c']
] as const;
const UID: Record<string, number> = { a: 1, b: 2, c: 3 };

let dir: string;
let database: Db;
const run = (sql: string) => database.$client.prepare(sql).run();

beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'arena-db-'));
	database = openDatabase(path.join(dir, 'test.db'));
	migrateDb(database);
});

afterEach(() => {
	database.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

function seedSeasonAndUsers() {
	run(
		`INSERT INTO season (id, name, perfs, starts_at, ends_at, config, created_at)
		 VALUES ('s1', 'Season 1', '["blitz"]', 1, 2, '{}', 1)`
	);
	for (const [id, name] of USERS)
		run(
			`INSERT INTO user (id, display_name, name_key, birth_date, rules_accepted_at, created_at)
			 VALUES (${id}, '${name}', '${name}', '2000-01-01', 1, 1)`
		);
}

const trophy = (id: string, user: string, rank: number, revoked = 'NULL') =>
	`INSERT INTO trophy (id, season_id, user_id, rank, awarded_at, revoked_at)
	 VALUES ('${id}', 's1', ${UID[user]}, ${rank}, 1, ${revoked})`;

describe('migrations on an empty database', () => {
	it('create every table of ARCHITECTURE section 3', () => {
		const tables = database.$client
			.prepare(
				`SELECT name FROM sqlite_master WHERE type = 'table'
				 AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_drizzle%' ESCAPE '\\' ORDER BY name`
			)
			.all()
			.map((row) => (row as { name: string }).name);
		expect(tables).toEqual(EXPECTED_TABLES);
	});

	it('apply the pragmas', () => {
		const pragma = (name: string) => database.$client.pragma(name, { simple: true });
		expect(pragma('journal_mode')).toBe('wal');
		expect(pragma('foreign_keys')).toBe(1);
		expect(pragma('synchronous')).toBe(1);
		expect(pragma('busy_timeout')).toBeGreaterThan(0);
	});

	it('run twice without error', () => {
		expect(() => migrateDb(database)).not.toThrow();
	});
});

describe('audit_log triggers', () => {
	const insert = (prev: string, hash: string) =>
		run(
			`INSERT INTO audit_log (at, actor, action, payload, prev_hash, hash)
			 VALUES (1, 'admin', 'x', '{}', '${prev}', '${hash}')`
		);

	it('forbid UPDATE and DELETE', () => {
		insert(GENESIS, 'h1');
		expect(() => run(`UPDATE audit_log SET actor = 'evil'`)).toThrow(/append-only/);
		expect(() => run(`DELETE FROM audit_log`)).toThrow(/append-only/);
	});

	it('only accept a row that extends the chain', () => {
		expect(() => insert('wrong', 'h1')).toThrow(/prev_hash/);
		insert(GENESIS, 'h1');
		expect(() => insert(GENESIS, 'h2')).toThrow(/prev_hash/);
		insert('h1', 'h2');
	});
});

describe('arena mirror', () => {
	const insertGame = (id: string, seq: number, state: string, before: string) =>
		run(
			`INSERT INTO game (id, seq, white_id, black_id, init_cs, inc_cs, rated, perf, src,
			   start_ms, end_ms, status, result, plies, rating_state, w_before, b_before,
			   moves, clk, mirrored_at)
			 VALUES ('${id}', ${seq}, 1, 2, 18000, 0, 1, 3, 0, 1, 2, 'resign', '1-0', 0,
			   '${state}', ${before}, ${before}, '', '[]', 3)`
		);
	const insertSide = (user: number, game: string, color: string) =>
		run(
			`INSERT INTO game_side (user_id, game_id, color, opponent_id, perf, rated, end_ms, listed)
			 VALUES (${user}, '${game}', '${color}', 9, 3, 1, 2, 1)`
		);

	it('keys the per-player tables without a rowid', () => {
		const withoutRowid = database.$client
			.prepare(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%WITHOUT ROWID'`
			)
			.all()
			.map((row) => (row as { name: string }).name)
			.sort();
		expect(withoutRowid).toEqual([
			'game_side',
			'leaderboard_entry',
			'player_rating',
			'rating_dirty'
		]);
	});

	it('requires both rating snapshots exactly when the rating was applied', () => {
		insertGame('aaaaaaaa', 1, 'applied', '1500');
		insertGame('bbbbbbbb', 2, 'unrated', 'NULL');
		expect(() => insertGame('cccccccc', 3, 'applied', 'NULL')).toThrow(/CHECK/);
		expect(() => insertGame('dddddddd', 4, 'failed', '1500')).toThrow(/CHECK/);
		expect(() => insertGame('eeeeeeee', 5, 'pending', 'NULL')).toThrow(/CHECK/);
		expect(() => insertGame('ffffffff', 1, 'unrated', 'NULL')).toThrow(/UNIQUE/);
	});

	it('accepts only known statuses and results, and 0/1 flags', () => {
		const insert = (status: string, result: string, rated: string) =>
			run(
				`INSERT INTO game (id, seq, white_id, black_id, init_cs, inc_cs, rated, perf, src,
				   start_ms, end_ms, status, result, plies, rating_state, moves, clk, mirrored_at)
				 VALUES ('aaaaaaaa', 1, 1, 2, 18000, 0, ${rated}, 3, 0, 1, 2, '${status}',
				   '${result}', 0, 'unrated', '', '[]', 3)`
			);
		expect(() => insert('exploded', '1-0', '1')).toThrow(/CHECK/);
		expect(() => insert('resign', '2-0', '1')).toThrow(/CHECK/);
		expect(() => insert('resign', '1-0', '2')).toThrow(/CHECK/);
		insert('noStart', '*', '0');
		expect(() =>
			run(
				`INSERT INTO game_side (user_id, game_id, color, opponent_id, perf, rated, end_ms, listed)
				 VALUES (1, 'aaaaaaaa', 'w', 2, 3, 1, 2, 7)`
			)
		).toThrow(/CHECK/);
	});

	it('ties a side to a mirrored game and a known color', () => {
		expect(() => insertSide(1, 'aaaaaaaa', 'w')).toThrow(/FOREIGN KEY/);
		insertGame('aaaaaaaa', 1, 'unrated', 'NULL');
		insertSide(1, 'aaaaaaaa', 'w');
		expect(() => insertSide(2, 'aaaaaaaa', 'x')).toThrow(/CHECK/);
		expect(() => insertSide(1, 'aaaaaaaa', 'b')).toThrow(/UNIQUE/);
	});
});

const trophyShared = (id: string, user: string, rank: number, shared: number) =>
	`INSERT INTO trophy (id, season_id, user_id, rank, awarded_at, shared)
	 VALUES ('${id}', 's1', ${UID[user]}, ${rank}, 1, ${shared})`;

describe('trophy uniqueness', () => {
	it('allows one active holder per rank and one rank per player', () => {
		seedSeasonAndUsers();
		run(trophy('t1', 'a', 1));
		expect(() => run(trophy('t2', 'b', 1))).toThrow(/UNIQUE/);
		expect(() => run(trophy('t3', 'a', 2))).toThrow(/UNIQUE/);
		run(trophy('t4', 'b', 2));
	});

	it('lets a shared rank have several holders only when all carry shared = 1', () => {
		seedSeasonAndUsers();
		run(trophyShared('t1', 'a', 1, 1));
		run(trophyShared('t2', 'b', 1, 1));
		expect(() => run(trophyShared('t3', 'c', 1, 0))).toThrow(/shared/);
		expect(() => run(trophyShared('t4', 'a', 2, 1))).toThrow(/UNIQUE/);
	});

	it('rejects a shared holder next to an unshared one', () => {
		seedSeasonAndUsers();
		run(trophy('t1', 'a', 1));
		expect(() => run(trophyShared('t2', 'b', 1, 1))).toThrow(/shared/);
		expect(() => run(`UPDATE trophy SET shared = 1 WHERE id = 't1'`)).not.toThrow();
		run(trophyShared('t3', 'b', 1, 1));
	});

	it('frees the rank and the player once a trophy is revoked', () => {
		seedSeasonAndUsers();
		run(trophy('t1', 'a', 1));
		run(`UPDATE trophy SET revoked_at = 5 WHERE id = 't1'`);
		run(trophy('t2', 'b', 1));
		run(trophy('t3', 'a', 3));
	});

	it('rejects a rank outside 1..3', () => {
		seedSeasonAndUsers();
		expect(() => run(trophy('t1', 'a', 4))).toThrow(/CHECK/);
		expect(() => run(trophy('t2', 'a', 0))).toThrow(/CHECK/);
	});
});

describe('season_invite', () => {
	const invite = (id: string, maxUses: string, uses = 0) =>
		run(
			`INSERT INTO season_invite (id, season_id, code_hash, max_uses, uses, created_by, created_at)
			 VALUES ('${id}', 's1', 'h-${id}', ${maxUses}, ${uses}, 'admin', 1)`
		);
	const redeem = (id: string, now: number) =>
		database.$client
			.prepare(
				`UPDATE season_invite SET uses = uses + 1 WHERE id = ?
				 AND uses < COALESCE(max_uses, uses + 1) AND revoked_at IS NULL
				 AND (expires_at IS NULL OR expires_at > ?)`
			)
			.run(id, now).changes;

	it('enforces the uses CHECK and the unique code hash', () => {
		seedSeasonAndUsers();
		expect(() => invite('i1', '2', -1)).toThrow(/CHECK/);
		expect(() => invite('i1', '2', 3)).toThrow(/CHECK/);
		invite('i1', 'NULL', 5);
		expect(() => invite('i1b', 'NULL')).not.toThrow();
		expect(() =>
			run(
				`INSERT INTO season_invite (id, season_id, code_hash, created_by, created_at)
				 VALUES ('dup', 's1', 'h-i1', 'admin', 1)`
			)
		).toThrow(/UNIQUE/);
	});

	it('compare-and-set redeems at most max_uses times', () => {
		seedSeasonAndUsers();
		invite('i1', '2');
		expect([redeem('i1', 10), redeem('i1', 10), redeem('i1', 10)]).toEqual([1, 1, 0]);
	});

	it('refuses revoked and expired invites and never caps an unlimited one', () => {
		seedSeasonAndUsers();
		invite('i1', 'NULL');
		invite('i2', 'NULL');
		invite('i3', 'NULL');
		run(`UPDATE season_invite SET revoked_at = 5 WHERE id = 'i2'`);
		run(`UPDATE season_invite SET expires_at = 100 WHERE id = 'i3'`);
		expect(redeem('i1', 10)).toBe(1);
		expect(redeem('i1', 10)).toBe(1);
		expect(redeem('i2', 10)).toBe(0);
		expect(redeem('i3', 100)).toBe(0);
		expect(redeem('i3', 99)).toBe(1);
	});

	it('links a participant to an invite and defaults registration to open', () => {
		seedSeasonAndUsers();
		invite('i1', '1');
		run(
			`INSERT INTO season_participant (season_id, user_id, joined_at, invite_id)
			 VALUES ('s1', 1, 1, 'i1')`
		);
		expect(() =>
			run(
				`INSERT INTO season_participant (season_id, user_id, joined_at, invite_id)
				 VALUES ('s1', 2, 1, 'nope')`
			)
		).toThrow(/FOREIGN/);
		const row = database.$client.prepare(`SELECT registration FROM season`).get();
		expect(row).toEqual({ registration: 'open' });
		expect(() => run(`UPDATE season SET registration = 'x'`)).toThrow(/CHECK/);
	});
});

describe('S2c columns', () => {
	const columns = (table: string) =>
		database.$client
			.prepare(`SELECT name FROM pragma_table_info('${table}')`)
			.all()
			.map((r) => (r as { name: string }).name);

	it('exist, and tournament.multiplier is gone', () => {
		expect(columns('season_live')).toEqual(['season_id', 'payload', 'computed_at']);
		expect(columns('tournament_result')).toEqual(
			expect.arrayContaining(['games_played', 'tie_break', 'absent'])
		);
		expect(columns('tournament')).toEqual(
			expect.arrayContaining(['perf', 'finished_at', 'bracket_cap', 'field_size'])
		);
		expect(columns('tournament')).not.toContain('multiplier');
		expect(columns('tournament_game')).toContain('evals');
		expect(columns('trophy')).toContain('shared');
		expect(columns('season_participant')).toContain('invite_id');
	});

	it('default games_played to null and absent to 0', () => {
		seedSeasonAndUsers();
		run(
			`INSERT INTO tournament (id, lichess_id, kind, name, clock, starts_at, status)
			 VALUES ('t', 'L', 'arena', 'n', '3+0', 1, 'finished')`
		);
		run(
			`INSERT INTO tournament_result (tournament_id, user_id, lichess_rank, fetched_at)
			 VALUES ('t', 1, 1, 1)`
		);
		expect(
			database.$client
				.prepare(`SELECT games_played, tie_break, absent FROM tournament_result`)
				.get()
		).toEqual({ games_played: null, tie_break: null, absent: 0 });
	});
});

describe('migration paths', () => {
	const schemaOf = (db: Db) =>
		db.$client
			.prepare(
				`SELECT type, name, sql FROM sqlite_master
				 WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_drizzle%' ESCAPE '\\'
				 ORDER BY type, name`
			)
			.all();

	it('end identical from empty and from the 0000 + 0001 state', () => {
		const early = path.join(dir, 'early');
		cpSync('./drizzle', early, { recursive: true });
		const journalFile = path.join(early, 'meta', '_journal.json');
		const journal = JSON.parse(readFileSync(journalFile, 'utf8'));
		journal.entries = journal.entries.slice(0, 2);
		writeFileSync(journalFile, JSON.stringify(journal));

		const upgraded = openDatabase(path.join(dir, 'upgraded.db'));
		try {
			migrateDb(upgraded, early);
			expect(
				schemaOf(upgraded).some((r) => (r as { name: string }).name === 'team_member')
			).toBe(false);
			migrateDb(upgraded);
			expect(schemaOf(upgraded)).toEqual(schemaOf(database));
		} finally {
			upgraded.$client.close();
		}
	});

	it('clears every Lichess-era account and keeps seasons, tournaments and the audit chain', () => {
		const before = path.join(dir, 'before');
		cpSync('./drizzle', before, { recursive: true });
		const journalFile = path.join(before, 'meta', '_journal.json');
		const journal = JSON.parse(readFileSync(journalFile, 'utf8'));
		journal.entries = journal.entries.filter((entry: { tag: string }) => entry.tag < '0010');
		writeFileSync(journalFile, JSON.stringify(journal));

		const old = openDatabase(path.join(dir, 'lichess.db'));
		try {
			migrateDb(old, before);
			const exec = (sql: string) => old.$client.prepare(sql).run();
			exec(
				`INSERT INTO season (id, name, perfs, starts_at, ends_at, config, team_id, created_at)
				 VALUES ('s1', 'Season 1', '["blitz"]', 1, 2, '{}', 'team', 1)`
			);
			exec(
				`INSERT INTO user (lichess_id, username, created_at) VALUES ('magnus', 'Magnus', 1)`
			);
			exec(
				`INSERT INTO trophy (id, season_id, user_id, rank, awarded_at)
				 VALUES ('t1', 's1', 'magnus', 1, 1)`
			);
			exec(
				`INSERT INTO session (id, user_id, created_at, expires_at, last_seen_at)
				 VALUES ('s', 'magnus', 1, 2, 1)`
			);
			const audits = old.$client.prepare('SELECT count(*) AS n FROM audit_log').get();

			migrateDb(old);
			const count = (table: string) =>
				(old.$client.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number })
					.n;
			expect([count('user'), count('trophy'), count('session')]).toEqual([0, 0, 0]);
			expect(count('season')).toBe(1);
			expect(old.$client.prepare('SELECT count(*) AS n FROM audit_log').get()).toEqual(
				audits
			);
			expect(schemaOf(old)).toEqual(schemaOf(database));
		} finally {
			old.$client.close();
		}
	});
});
