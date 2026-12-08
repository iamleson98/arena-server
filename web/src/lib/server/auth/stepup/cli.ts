import { statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { and, eq, gt, sql } from 'drizzle-orm';
import { DEFAULT_DATABASE_PATH, openDatabase, type Db } from '../../db/connection.ts';
import { adminEnrolCode, adminTotp, session, user } from '../../db/schema.ts';
import { userActor } from '../../db/ids.ts';
import { AuthConfigError, adminIds, parseUserId, type Env } from '../config.ts';
import { safeErrorMessage } from '../scrub.ts';
import { revokeAllSessions } from '../sessions.ts';
import { auditAdminAuth } from './audit.ts';
import { PERMANENT_LOCK } from './lockouts.ts';
import {
	ENROL_CODE_TTL_MS,
	formatEnrolCode,
	getTotp,
	issueEnrolCode,
	pendingEnrolCodes
} from './store.ts';

const USAGE = `usage: portal admin <command>
  enrol <user_id>   issue a one-time enrolment code (15 minutes, single use) for an allow-listed admin
  reset <user_id>   delete the admin's TOTP and sign them out everywhere
  status               who is enrolled, locked, or holds a pending code`;

export type PortalIo = { out: (line: string) => void; err: (line: string) => void };

const actor = (): string => {
	try {
		return `cli:${userInfo().username}`;
	} catch {
		return 'cli';
	}
};

const isoTime = (ms: number): string => new Date(ms).toISOString();

type Run = { env: Env; io: PortalIo; now: number; db: Db };

function parseId(raw: string | undefined, io: PortalIo): number | null {
	const id = parseUserId((raw ?? '').trim());
	if (id === null) io.err('error: expected a user id (a positive integer)');
	return id;
}

/**
 * `admin enrol <id>`: the id must be in `ADMIN_USER_IDS`, must belong to an account, and must
 * not be enrolled already. The code is printed here and nowhere else; only its hash is stored.
 */
function enrol(run: Run, rawId: string | undefined): number {
	const { db, env, io, now } = run;
	const id = parseId(rawId, io);
	if (id === null) return 2;
	if (!adminIds(env).has(id)) {
		io.err(`refused: ${id} is not in ADMIN_USER_IDS`);
		return 1;
	}
	const issued = db.transaction(
		(tx) => {
			const known = tx
				.select({ disabled: user.disabled })
				.from(user)
				.where(eq(user.id, id))
				.get();
			if (!known) return { refused: `${id} is not an account: sign up first` };
			if (known.disabled) return { refused: `${id} is disabled` };
			if (getTotp(tx, id)) {
				return { refused: `${id} is already enrolled: run "admin reset ${id}" first` };
			}
			return issueEnrolCode(tx, { userId: id, actor: actor(), now });
		},
		{ behavior: 'immediate' }
	);
	if ('refused' in issued) {
		io.err(`refused: ${issued.refused}`);
		return 1;
	}
	const where = env.ORIGIN ? `${env.ORIGIN.replace(/\/+$/, '')}/admin/enrol` : '/admin/enrol';
	io.out(
		`Enrolment code for ${id} (shown once, valid ${ENROL_CODE_TTL_MS / 60_000} minutes, works once):`
	);
	io.out('');
	io.out(`  ${formatEnrolCode(issued.code)}`);
	io.out('');
	io.out(`Sign in as ${id}, open ${where} and enter it.`);
	return 0;
}

/** `admin reset <id>`: the recovery path for a lost authenticator. CLI only, audited. */
function reset(run: Run, rawId: string | undefined): number {
	const { db, io, now } = run;
	const id = parseId(rawId, io);
	if (id === null) return 2;
	const result = db.transaction(
		(tx) => {
			const hadTotp = getTotp(tx, id) !== undefined;
			tx.delete(adminTotp).where(eq(adminTotp.userId, id)).run();
			// every code of the account, spent ones too: a pending enrolment dies with them
			const codes = tx
				.delete(adminEnrolCode)
				.where(eq(adminEnrolCode.userId, id))
				.run().changes;
			const sessionsRevoked = revokeAllSessions(tx, id);
			auditAdminAuth(tx, {
				at: now,
				actor: actor(),
				action: 'admin.reset',
				target: userActor(id),
				payload: { hadTotp, codesRevoked: codes, sessionsRevoked }
			});
			return { hadTotp, codes, sessionsRevoked };
		},
		{ behavior: 'immediate' }
	);
	io.out(
		`${id}: ${result.hadTotp ? 'TOTP deleted' : 'no TOTP was enrolled'}, ` +
			`${result.codes} enrolment code(s) removed, ${result.sessionsRevoked} session(s) revoked`
	);
	io.out(`Run "admin enrol ${id}" to enrol again.`);
	return 0;
}

/** `admin status`: allow-listed admins and anyone who holds a TOTP; never a secret or a hash. */
function status(run: Run): number {
	const { db, env, io, now } = run;
	const listed = adminIds(env);
	const enrolled = db.select().from(adminTotp).all();
	const ids = [...new Set([...listed, ...enrolled.map((row) => row.userId)])].sort(
		(a, b) => a - b
	);
	if (ids.length === 0) {
		io.out('no admin: ADMIN_USER_IDS is empty and nobody is enrolled');
		return 0;
	}
	for (const id of ids) {
		const row = enrolled.find((candidate) => candidate.userId === id);
		const known =
			db.select({ id: user.id }).from(user).where(eq(user.id, id)).get() !== undefined;
		const sessions = db
			.select({
				live: sql<number>`count(*)`,
				verified: sql<number>`coalesce(sum(${session.adminVerifiedUntil} > ${now}), 0)`
			})
			.from(session)
			.where(and(eq(session.userId, id), gt(session.expiresAt, now)))
			.get();
		const parts = [
			listed.has(id) ? 'allow-listed' : 'NOT in ADMIN_USER_IDS',
			known ? 'account exists' : 'NO such account',
			row ? `enrolled ${isoTime(row.enrolledAt)}` : 'not enrolled'
		];
		if (row && row.lockedUntil !== null && row.lockedUntil >= PERMANENT_LOCK) {
			parts.push(`LOCKED until "admin reset ${id}" (3 lockouts in 24 h)`);
		} else if (row && row.lockedUntil !== null && row.lockedUntil > now) {
			parts.push(`LOCKED until ${isoTime(row.lockedUntil)}`);
		}
		if (row && row.failedCount > 0) parts.push(`${row.failedCount} failed code(s)`);
		parts.push(`${pendingEnrolCodes(db, id, now)} pending code(s)`);
		parts.push(`${sessions?.live ?? 0} session(s), ${sessions?.verified ?? 0} stepped up`);
		io.out(`${id}: ${parts.join(', ')}`);
	}
	return 0;
}

/**
 * The `portal` command line (`bun run portal -- admin enrol <user_id>`). It opens the same
 * SQLite file as the server (`DATABASE_PATH`; WAL, so the server can keep running; every write
 * is one immediate transaction with its audit row). It must run as the service user that owns
 * the database (0600 files, WAL and SHM included): root, or another user than the file's owner,
 * is refused, and a database that does not exist is an error, not a new empty file. Exit codes:
 * 0 done, 1 refused, 2 bad usage or environment. Nothing printed here is a secret except the
 * enrolment code, once, by design.
 */
export function runPortal(
	argv: readonly string[],
	io: PortalIo,
	options: { env?: Env; now?: number; open?: (file: string) => Db; uid?: number } = {}
): number {
	const env = options.env ?? process.env;
	const args = argv[0] === '--' ? argv.slice(1) : argv;
	const [area, command, target, ...extra] = args;
	const wanted =
		area === 'admin' &&
		extra.length === 0 &&
		((command === 'status' && target === undefined) ||
			((command === 'enrol' || command === 'reset') && target !== undefined));
	if (!wanted) {
		io.err(USAGE);
		return 2;
	}
	const file = env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH;
	const uid = options.uid ?? process.getuid?.();
	if (uid === 0) {
		io.err(
			'refused: do not run the portal as root; run it as the service user that owns the database'
		);
		return 2;
	}
	try {
		const owner = statSync(file).uid;
		if (uid !== undefined && owner !== uid) {
			io.err(
				`refused: the database belongs to uid ${owner}, not to you (uid ${uid}); run it as the service user`
			);
			return 2;
		}
	} catch {
		io.err(`error: the database file does not exist or cannot be read: ${file}`);
		return 2;
	}
	let db: Db;
	try {
		db = (options.open ?? openDatabase)(file);
	} catch (error) {
		io.err(`error: cannot open the database: ${safeErrorMessage(error)}`);
		return 2;
	}
	try {
		const run: Run = { db, env, io, now: options.now ?? Date.now() };
		if (command === 'enrol') return enrol(run, target);
		if (command === 'reset') return reset(run, target);
		return status(run);
	} catch (error) {
		const detail = error instanceof AuthConfigError ? error.message : safeErrorMessage(error);
		io.err(`error: ${detail}`);
		if (/no such table/i.test(detail))
			io.err('hint: run the migrations first (bun run db:migrate)');
		return 2;
	} finally {
		db.$client.close();
	}
}
