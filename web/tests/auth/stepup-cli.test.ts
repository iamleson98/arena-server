import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { beginEnrol, completeEnrol } from '../../src/lib/server/auth/stepup/enrol.ts';
import { base32Decode } from '../../src/lib/server/auth/stepup/base32.ts';
import { runPortal } from '../../src/lib/server/auth/stepup/cli.ts';
import { PERMANENT_LOCK } from '../../src/lib/server/auth/stepup/lockouts.ts';
import { hotp, stepAt } from '../../src/lib/server/auth/stepup/totp.ts';
import { verifyStepUp } from '../../src/lib/server/auth/stepup/verify.ts';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { adminEnrolCode, adminTotp, session } from '../../src/lib/server/db/schema.ts';
import { seedUser } from './harness.ts';
import { KEY, MINUTE, STEP_UP_MS, T0, adminSession, auditRows } from './stepup-fixture.ts';

let dir: string;
let file: string;
/** The running server's own connection to the same file. */
let server: Db;

beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'portal-cli-'));
	file = path.join(dir, 'arena.db');
	server = openDatabase(file);
	migrateDb(server);
	seedUser(server, 'boss');
	seedUser(server, 'admin1');
});
afterEach(() => {
	server.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const ENV = () => ({
	DATABASE_PATH: file,
	ADMIN_LICHESS_IDS: 'Boss, admin1',
	ORIGIN: 'https://chess.example.org/'
});

function portal(
	args: string[],
	now = T0,
	env: Record<string, string | undefined> = ENV(),
	uid?: number
) {
	const out: string[] = [];
	const err: string[] = [];
	const status = runPortal(
		args,
		{ out: (line) => out.push(line), err: (line) => err.push(line) },
		{ env, now, uid }
	);
	return { status, out: out.join('\n'), err: err.join('\n') };
}

const codeFrom = (output: string): string => {
	const match = /^ {2}([A-Z2-7]{4}(?:-[A-Z2-7]{4}){7})$/m.exec(output);
	if (!match) throw new Error(`no code in: ${output}`);
	return match[1]!;
};

describe('portal admin enrol', () => {
	it('prints a one-time code once, stores only its hash and audits it', () => {
		const result = portal(['admin', 'enrol', 'boss']);
		expect(result).toMatchObject({ status: 0, err: '' });
		const code = codeFrom(result.out);
		expect(result.out).toContain('15 minutes');
		expect(result.out).toContain('https://chess.example.org/admin/enrol');

		const rows = server.select().from(adminEnrolCode).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			userId: 'boss',
			codeHash: sha256Hex(code.replace(/-/g, '')),
			expiresAt: T0 + 15 * MINUTE
		});
		expect(JSON.stringify(rows)).not.toContain(code.replace(/-/g, ''));
		const [entry] = auditRows(server);
		expect(entry).toMatchObject({ action: 'admin.enrol.code_issued', target: 'boss' });
		expect(entry!.actor).toMatch(/^cli(:|$)/);
		expect(JSON.stringify(entry)).not.toContain(code.replace(/-/g, ''));
	});

	it('refuses an id outside ADMIN_LICHESS_IDS, a stranger and bad input, creating nothing', () => {
		seedUser(server, 'player');
		for (const [args, message] of [
			[['admin', 'enrol', 'player'], 'not in ADMIN_LICHESS_IDS'],
			[['admin', 'enrol', 'Not A Valid ID'], 'Lichess id']
		] as const) {
			const result = portal([...args]);
			expect(result.status, args.join(' ')).not.toBe(0);
			expect(result.err).toContain(message);
			expect(result.out).toBe('');
		}
		const nobody = portal(['admin', 'enrol', 'boss'], T0, { ...ENV(), ADMIN_LICHESS_IDS: '' });
		expect(nobody).toMatchObject({ status: 1 });
		expect(server.select().from(adminEnrolCode).all()).toEqual([]);
	});

	it('refuses an admin who has never signed in, a disabled one, and one already enrolled', () => {
		const env = { ...ENV(), ADMIN_LICHESS_IDS: 'boss,admin1,ghost' };
		const ghost = portal(['admin', 'enrol', 'ghost'], T0, env);
		expect(ghost).toMatchObject({ status: 1 });
		expect(ghost.err).toContain('has not signed in');

		seedUser(server, 'ghost', { disabled: true });
		expect(portal(['admin', 'enrol', 'ghost'], T0, env).err).toContain('disabled');

		server
			.insert(adminTotp)
			.values({
				userId: 'admin1',
				secretEnc: 'x',
				lastStep: 0,
				failedCount: 0,
				enrolledAt: T0
			})
			.run();
		const enrolled = portal(['admin', 'enrol', 'admin1']);
		expect(enrolled).toMatchObject({ status: 1 });
		expect(enrolled.err).toContain('admin reset admin1');
		expect(server.select().from(adminEnrolCode).all()).toEqual([]);
	});

	it('runs end to end with a server that keeps running: code, enrolment, step-up, status, reset', () => {
		const code = codeFrom(portal(['admin', 'enrol', 'boss']).out);

		// the server (its own connection, WAL) takes the code and finishes the enrolment
		const now = T0 + 2 * MINUTE;
		const started = beginEnrol(server, {
			lichessId: 'boss',
			code,
			accessEmail: null,
			now,
			key: KEY,
			issuer: 'Chess Arena'
		});
		if (!started.ok) throw new Error(started.reason);
		const secret = base32Decode(started.secretBase32)!;
		const first = adminSession(server, 'boss', T0);
		const done = completeEnrol(server, {
			lichessId: 'boss',
			pending: started.pending,
			code: hotp(secret, stepAt(now)),
			accessEmail: null,
			now,
			key: KEY,
			sessionId: first.id,
			verifiedForMs: STEP_UP_MS
		});
		if (!done.ok) throw new Error(done.reason);
		const verified = verifyStepUp(server, {
			lichessId: 'boss',
			sessionId: sha256Hex(done.session.token),
			code: hotp(secret, stepAt(now) + 1),
			accessEmail: null,
			now: now + 30_000,
			key: KEY,
			verifiedForMs: STEP_UP_MS
		});
		if (!verified.ok) throw new Error(verified.reason);

		const status = portal(['admin', 'status'], now + 40_000);
		expect(status.status).toBe(0);
		expect(status.out).toMatch(
			/^boss: allow-listed, has signed in, enrolled \d{4}-\d{2}-\d{2}T/m
		);
		expect(status.out).toContain('0 pending code(s), 1 session(s), 1 stepped up');
		expect(status.out).toMatch(/^admin1: allow-listed, has signed in, not enrolled/m);
		expect(status.out).not.toContain(started.secretBase32);

		// enrolling again is refused until the TOTP is reset
		expect(portal(['admin', 'enrol', 'boss'], now + 50_000).status).toBe(1);

		const reset = portal(['admin', 'reset', 'boss'], now + 60_000);
		expect(reset).toMatchObject({ status: 0 });
		expect(reset.out).toContain('TOTP deleted');
		expect(reset.out).toContain('1 session(s) revoked');
		expect(server.select().from(adminTotp).all()).toEqual([]);
		expect(server.select().from(session).all()).toEqual([]);
		expect(server.select().from(adminEnrolCode).all()).toEqual([]);

		// every step left its row in the hash chain, the reset last
		expect(auditRows(server).map((row) => row.action)).toEqual([
			'admin.enrol.code_issued',
			'admin.enrol.begin',
			'admin.enrol.complete',
			'admin.stepup.success',
			'admin.reset'
		]);
		expect(auditRows(server).at(-1)).toMatchObject({
			target: 'boss',
			payload: { hadTotp: true, sessionsRevoked: 1 }
		});
		// ... and an admin can enrol again afterwards
		expect(portal(['admin', 'enrol', 'boss'], now + 70_000).status).toBe(0);
	});
});

describe('portal admin reset and status', () => {
	it('resets an account that has nothing enrolled without failing, and audits it', () => {
		const result = portal(['admin', 'reset', 'admin1']);
		expect(result).toMatchObject({ status: 0 });
		expect(result.out).toContain('no TOTP was enrolled');
		expect(auditRows(server).at(-1)).toMatchObject({
			action: 'admin.reset',
			payload: { hadTotp: false }
		});
	});

	it('works for an id that is no longer allow-listed (a removed admin is still reset)', () => {
		expect(
			portal(['admin', 'reset', 'boss'], T0, { ...ENV(), ADMIN_LICHESS_IDS: 'admin1' }).status
		).toBe(0);
	});

	it('reports a lockout and a pending code in the status', () => {
		portal(['admin', 'enrol', 'admin1'], T0);
		server
			.insert(adminTotp)
			.values({
				userId: 'boss',
				secretEnc: 'x',
				lastStep: 0,
				failedCount: 2,
				lockedUntil: T0 + 10 * MINUTE,
				enrolledAt: T0
			})
			.run();
		const { out } = portal(['admin', 'status'], T0 + MINUTE);
		expect(out).toContain('LOCKED until');
		expect(out).toContain('2 failed code(s)');
		expect(out).toMatch(/^admin1: .*1 pending code\(s\)/m);
	});

	it('says that a permanent lockout needs `portal admin reset`', () => {
		server
			.insert(adminTotp)
			.values({
				userId: 'boss',
				secretEnc: 'x',
				lastStep: 0,
				failedCount: 0,
				lockedUntil: PERMANENT_LOCK,
				enrolledAt: T0
			})
			.run();
		expect(portal(['admin', 'status']).out).toContain('LOCKED until "admin reset boss"');
		expect(portal(['admin', 'reset', 'boss']).status).toBe(0);
		expect(server.select().from(adminTotp).all()).toEqual([]);
	});

	it('says so when there is no admin at all', () => {
		const result = portal(['admin', 'status'], T0, { ...ENV(), ADMIN_LICHESS_IDS: '' });
		expect(result.out).toContain('no admin');
	});
});

describe('portal usage and environment', () => {
	it.each([
		[[]],
		[['admin']],
		[['admin', 'enrol']],
		[['admin', 'enrol', 'a', 'b']],
		[['admin', 'status', 'boss']],
		[['admin', 'delete', 'boss']],
		[['season', 'enrol', 'boss']]
	])('prints the usage for %j and exits 2', (args) => {
		const result = portal(args);
		expect(result.status).toBe(2);
		expect(result.err).toContain('usage: portal admin');
	});

	it('accepts the `--` that `bun run portal --` may pass through', () => {
		expect(portal(['--', 'admin', 'status']).status).toBe(0);
	});

	it('explains an unmigrated database, a missing one and a bad allow-list', () => {
		const empty = path.join(dir, 'empty.db');
		openDatabase(empty).$client.close(); // a file with no tables
		const unmigrated = portal(['admin', 'status'], T0, { ...ENV(), DATABASE_PATH: empty });
		expect(unmigrated.status).toBe(2);
		expect(unmigrated.err).toContain('migrations');
		// never a new empty database in the wrong place
		const missing = path.join(dir, 'typo.db');
		const absent = portal(['admin', 'status'], T0, { ...ENV(), DATABASE_PATH: missing });
		expect(absent.status).toBe(2);
		expect(absent.err).toContain('does not exist');
		expect(existsSync(missing)).toBe(false);
		const bad = portal(['admin', 'enrol', 'boss'], T0, {
			...ENV(),
			ADMIN_LICHESS_IDS: 'boss, not valid'
		});
		expect(bad).toMatchObject({ status: 2 });
		expect(bad.err).toContain('ADMIN_LICHESS_IDS');
	});

	it('refuses to run as root or as another user than the database owner', () => {
		const me = process.getuid?.() ?? 1000;
		const root = portal(['admin', 'enrol', 'boss'], T0, ENV(), 0);
		expect(root.status).toBe(2);
		expect(root.err).toContain('root');
		const other = portal(['admin', 'enrol', 'boss'], T0, ENV(), me + 1);
		expect(other.status).toBe(2);
		expect(other.err).toContain('service user');
		expect(other.out).toBe('');
		expect(server.select().from(adminEnrolCode).all()).toEqual([]);
		expect(portal(['admin', 'status'], T0, ENV(), me).status).toBe(0);
	});
});

describe('the real command', () => {
	it('runs under node on the same database while the server holds it open', () => {
		const run = (args: string[]) =>
			spawnSync(process.execPath, ['scripts/portal.ts', ...args], {
				env: { PATH: process.env.PATH, ...ENV() },
				encoding: 'utf8'
			});
		const enrol = run(['admin', 'enrol', 'boss']);
		expect(enrol.status, enrol.stderr).toBe(0);
		expect(enrol.stdout).toMatch(/([A-Z2-7]{4}-){7}[A-Z2-7]{4}/);
		expect(server.select().from(adminEnrolCode).all()).toHaveLength(1);
		const refused = run(['admin', 'enrol', 'nobody']);
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain('not in ADMIN_LICHESS_IDS');
		expect(
			execFileSync(process.execPath, ['scripts/portal.ts', 'admin', 'status'], {
				env: { PATH: process.env.PATH, ...ENV() },
				encoding: 'utf8'
			})
		).toContain('boss: allow-listed');
	});
});
