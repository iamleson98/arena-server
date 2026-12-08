import { statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { desc } from 'drizzle-orm';
import { z } from 'zod';
import { DEFAULT_DATABASE_PATH, openDatabase, type Db } from '../db/connection.ts';
import { organizerToken } from '../db/schema.ts';
import { LICHESS_ID, type Env } from '../auth/config.ts';
import { safeErrorMessage } from '../auth/scrub.ts';
import type { PortalIo } from '../auth/stepup/cli.ts';
import { UserProfile } from '../lichess/schemas.ts';
import { decryptToken, encryptToken, parseTokenKey } from '../lichess/token.ts';
import { audit } from '../standings/audit.ts';
import { ulid } from './ids.ts';

const USAGE = `usage: portal organizer <command>
  set-token [--prompt]      read the Lichess API token from stdin (or a hidden prompt), check it
                            against Lichess, seal it with ORGANIZER_TOKEN_KEY and store it
  status [--online]         scopes, age, expiry, whether it decrypts; --online asks Lichess too
  revoke [--also-lichess]   delete the stored token (and revoke it at Lichess with the token itself)

The token is never an argument or an environment variable:
  bun run portal -- organizer set-token < token-file     (or: --prompt, hidden input)`;

/** Scopes the portal cannot work without; D-22 keeps everything else out. */
export const REQUIRED_SCOPES = ['tournament:write', 'team:lead'] as const;
/** Allowed without a warning: `team:read` (join requests list), `msg:write` (announcements, pm-all). */
export const EXPECTED_SCOPES = ['team:read', 'msg:write'] as const;
/** Prefilled Lichess form for the token of the organizer account. */
export const TOKEN_CREATION_URL =
	'https://lichess.org/account/oauth/token/create?scopes[]=tournament:write&scopes[]=team:lead&scopes[]=team:read&description=Chess+Arena+organizer';
const TOKEN_MANAGEMENT_URL = 'https://lichess.org/account/oauth/token';

const TOKEN_SHAPE = /^lip_[A-Za-z0-9]{16,64}$/;
const EXPIRY_WARNING_MS = 30 * 86_400_000;
const DAY_MS = 86_400_000;
const CALL_TIMEOUT_MS = 10_000;
const BODY_LIMIT = 1_000_000;
/** Environment variables that look like a way to hand over the token: refused, not read. */
const FORBIDDEN_ENV = ['ORGANIZER_TOKEN', 'LICHESS_TOKEN', 'LICHESS_API_TOKEN'] as const;

/** Where the token comes from: the real implementation lives in `scripts/portal.ts`. */
export interface TokenSource {
	isTty: boolean;
	/** The whole of stdin (a pipe or a redirected file). */
	read(): Promise<string>;
	/** A line typed with no echo. */
	prompt(): Promise<string>;
}

export interface OrganizerOptions {
	env?: Env;
	now?: number;
	uid?: number;
	open?: (file: string) => Db;
	fetch?: typeof fetch;
	allowInsecureBaseUrl?: boolean;
}

const actor = (): string => {
	try {
		return `cli:${userInfo().username}`;
	} catch {
		return 'cli';
	}
};

const isoTime = (ms: number): string => new Date(ms).toISOString();
const days = (ms: number): number => Math.floor(ms / DAY_MS);

class RemoteError extends Error {
	override readonly name = 'RemoteError';
}

interface Remote {
	fetch: typeof fetch;
	base: string;
	userAgent: string;
	teamId: string;
}

const TokenTestEntry = z.object({
	userId: z.string().min(1),
	scopes: z.string(),
	expires: z.number().int().nullable().optional()
});
const TokenTestResponse = z.record(z.string(), TokenTestEntry.nullable());
const TeamResponse = z.object({
	leader: z.object({ id: z.string() }).optional(),
	leaders: z.array(z.object({ id: z.string() })).optional()
});

export interface TokenInfo {
	userId: string;
	scopes: string[];
	expiresAt: number | null;
}

/** One Lichess call with a timeout and no redirects; failures carry fixed texts, never the request. */
async function call(
	remote: Remote,
	label: string,
	path: string,
	init: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; text: string }> {
	let response: Response;
	try {
		response = await remote.fetch(remote.base + path, {
			method: init.method ?? 'GET',
			body: init.body,
			headers: {
				'User-Agent': remote.userAgent,
				Accept: 'application/json',
				...init.headers
			},
			redirect: 'error',
			signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
		});
	} catch (error) {
		const timedOut = error instanceof Error && error.name === 'TimeoutError';
		throw new RemoteError(
			timedOut
				? `${label}: Lichess did not answer in ${CALL_TIMEOUT_MS / 1000} s`
				: `${label}: cannot reach Lichess`
		);
	}
	if (response.status === 429) {
		throw new RemoteError(
			`${label}: Lichess is rate limiting this server (429); wait a minute`
		);
	}
	const text = (await response.text()).slice(0, BODY_LIMIT);
	return { status: response.status, text };
}

function parseJson<T>(label: string, text: string, schema: z.ZodType<T>): T {
	try {
		return schema.parse(JSON.parse(text));
	} catch {
		throw new RemoteError(`${label}: unexpected answer from Lichess`);
	}
}

/** `POST /api/token/test`: who owns the token and what it may do; `null` when Lichess rejects it. */
export async function testToken(remote: Remote, token: string): Promise<TokenInfo | null> {
	const label = 'token test';
	const { status, text } = await call(remote, label, '/api/token/test', {
		method: 'POST',
		body: token,
		headers: { 'Content-Type': 'text/plain' }
	});
	if (status !== 200) throw new RemoteError(`${label}: Lichess answered HTTP ${status}`);
	const entry = parseJson(label, text, TokenTestResponse)[token];
	if (!entry) return null;
	return {
		userId: entry.userId.toLowerCase(),
		scopes: entry.scopes === '' ? [] : entry.scopes.split(',').map((scope) => scope.trim()),
		expiresAt: entry.expires ?? null
	};
}

async function accountFlag(remote: Remote, id: string): Promise<'ok' | 'flagged'> {
	const label = 'account check';
	const { status, text } = await call(remote, label, `/api/user/${encodeURIComponent(id)}`);
	if (status === 404) throw new RemoteError(`${label}: ${id} does not exist on Lichess`);
	if (status !== 200) throw new RemoteError(`${label}: Lichess answered HTTP ${status}`);
	const profile = parseJson(label, text, UserProfile);
	return profile.disabled || profile.tosViolation ? 'flagged' : 'ok';
}

async function isTeamLeader(remote: Remote, id: string): Promise<boolean> {
	const label = 'team check';
	const { status, text } = await call(
		remote,
		label,
		`/api/team/${encodeURIComponent(remote.teamId)}`
	);
	if (status === 404) throw new RemoteError(`${label}: team ${remote.teamId} does not exist`);
	if (status !== 200) throw new RemoteError(`${label}: Lichess answered HTTP ${status}`);
	const team = parseJson(label, text, TeamResponse);
	const leaders = [...(team.leaders ?? []), ...(team.leader ? [team.leader] : [])];
	return leaders.some((leader) => leader.id.toLowerCase() === id);
}

export function scopeProblems(scopes: readonly string[]): { missing: string[]; extra: string[] } {
	const allowed: readonly string[] = [...REQUIRED_SCOPES, ...EXPECTED_SCOPES];
	return {
		missing: REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope)),
		extra: scopes.filter((scope) => !allowed.includes(scope))
	};
}

type Run = {
	db: Db;
	env: Env;
	io: PortalIo;
	now: number;
	fetch: typeof fetch;
	allowInsecure: boolean;
	source: TokenSource;
};

function remoteOf(run: Run): Remote | string {
	const base = (run.env.LICHESS_BASE_URL?.trim() || 'https://lichess.org').replace(/\/+$/, '');
	if (!base.startsWith('https://') && !run.allowInsecure) {
		return 'LICHESS_BASE_URL must be an https URL';
	}
	const teamId = run.env.LICHESS_TEAM_ID?.trim().toLowerCase();
	if (!teamId) return 'LICHESS_TEAM_ID is not set';
	return {
		fetch: run.fetch,
		base,
		teamId,
		userAgent: run.env.LICHESS_USER_AGENT?.trim() || 'chess-arena-portal-cli'
	};
}

function organizerId(env: Env): string | null {
	const id = env.LICHESS_ORGANIZER_ID?.trim().toLowerCase() ?? '';
	return LICHESS_ID.test(id) ? id : null;
}

function readKey(env: Env): Buffer | null {
	try {
		return parseTokenKey(env.ORGANIZER_TOKEN_KEY);
	} catch {
		return null;
	}
}

function expiryLine(expiresAt: number | null, now: number): string {
	if (expiresAt === null) return 'expiry: none reported';
	if (expiresAt <= now) return `expiry: ${isoTime(expiresAt)} (EXPIRED)`;
	return `expiry: ${isoTime(expiresAt)} (${days(expiresAt - now)} days left)`;
}

/** Reads the secret, never from argv or env; a bare terminal is refused unless `--prompt`. */
async function readSecret(run: Run, prompt: boolean): Promise<string | null> {
	const { io, source } = run;
	if (source.isTty && !prompt) {
		io.err(
			'refused: stdin is a terminal. Pipe or redirect the token (< token-file), or pass --prompt for a hidden prompt'
		);
		return null;
	}
	const raw = prompt && source.isTty ? await source.prompt() : await source.read();
	const token = raw.trim();
	if (token === '') {
		io.err('refused: no token on stdin');
		return null;
	}
	if (!TOKEN_SHAPE.test(token)) {
		io.err(
			'refused: the input does not look like a Lichess personal token (lip_ followed by letters and digits)'
		);
		return null;
	}
	return token;
}

async function setToken(run: Run, prompt: boolean): Promise<number> {
	const { db, env, io, now } = run;
	const key = readKey(env);
	if (!key) {
		io.err('refused: ORGANIZER_TOKEN_KEY must be 32 bytes, base64 encoded');
		return 2;
	}
	const wanted = organizerId(env);
	if (!wanted) {
		io.err(
			'refused: LICHESS_ORGANIZER_ID must be the organizer account id (lowercase Lichess username)'
		);
		return 2;
	}
	const remote = remoteOf(run);
	if (typeof remote === 'string') {
		io.err(`refused: ${remote}`);
		return 2;
	}
	const token = await readSecret(run, prompt);
	if (token === null) return 1;

	let info: TokenInfo | null;
	try {
		info = await testToken(remote, token);
		if (info === null) {
			io.err('refused: Lichess says this token is invalid or revoked');
			return 1;
		}
		if (info.userId !== wanted) {
			io.err(
				`refused: the token belongs to ${info.userId}, not to the organizer account ${wanted} (LICHESS_ORGANIZER_ID)`
			);
			return 1;
		}
		const { missing, extra } = scopeProblems(info.scopes);
		if (missing.length > 0) {
			io.err(`refused: the token lacks the scope(s) ${missing.join(', ')}`);
			io.err(`create it with: ${TOKEN_CREATION_URL}`);
			return 1;
		}
		if (info.expiresAt !== null && info.expiresAt <= now) {
			io.err('refused: the token has already expired');
			return 1;
		}
		if ((await accountFlag(remote, wanted)) === 'flagged') {
			io.err(`refused: the Lichess account ${wanted} is closed or flagged`);
			return 1;
		}
		if (!(await isTeamLeader(remote, wanted))) {
			io.err(
				`refused: ${wanted} is not a leader of the team ${remote.teamId} (LICHESS_TEAM_ID)`
			);
			return 1;
		}
		for (const scope of extra) {
			io.err(
				`warning: extra scope ${scope}: the organizer token should carry only ${[...REQUIRED_SCOPES, ...EXPECTED_SCOPES].join(', ')} (D-22); create a narrower one`
			);
		}
	} catch (error) {
		io.err(`error: ${error instanceof RemoteError ? error.message : 'Lichess check failed'}`);
		return 2;
	}

	const stored: TokenInfo = info;
	const sealed = encryptToken(token, key, wanted);
	db.transaction(
		(tx) => {
			const replaced = tx.delete(organizerToken).run().changes;
			tx.insert(organizerToken)
				.values({
					id: ulid(now),
					lichessId: wanted,
					...sealed,
					scopes: stored.scopes,
					expiresAt: stored.expiresAt,
					createdAt: now
				})
				.run();
			audit(tx, {
				at: now,
				actor: actor(),
				action: 'organizer.token.set',
				target: wanted,
				payload: {
					lichessId: wanted,
					scopes: stored.scopes,
					expiresAt: stored.expiresAt,
					replaced
				}
			});
		},
		{ behavior: 'immediate' }
	);
	io.out(`organizer token stored for ${wanted}`);
	io.out(`scopes: ${stored.scopes.join(', ')}`);
	io.out(expiryLine(stored.expiresAt, now));
	if (stored.expiresAt !== null && stored.expiresAt - now < EXPIRY_WARNING_MS) {
		io.err('warning: the token expires in less than 30 days');
	}
	return 0;
}

async function status(run: Run, online: boolean): Promise<number> {
	const { db, env, io, now } = run;
	const rows = db.select().from(organizerToken).orderBy(desc(organizerToken.createdAt)).all();
	if (rows.length === 0) {
		io.out('no organizer token stored: run "organizer set-token"');
		return 1;
	}
	const key = readKey(env);
	const remote = online ? remoteOf(run) : null;
	if (typeof remote === 'string') {
		io.err(`refused: ${remote}`);
		return 2;
	}
	let problems = 0;
	for (const row of rows) {
		io.out(`organizer: ${row.lichessId}`);
		io.out(`scopes: ${row.scopes.join(', ')}`);
		io.out(`stored: ${isoTime(row.createdAt)} (${days(now - row.createdAt)} days ago)`);
		io.out(expiryLine(row.expiresAt, now));
		if (row.expiresAt !== null && row.expiresAt <= now) problems++;
		else if (row.expiresAt !== null && row.expiresAt - now < EXPIRY_WARNING_MS) {
			io.out('warning: expires in less than 30 days: create a new token and run set-token');
		}
		if (row.revokedAt !== null)
			io.out(`revoked: ${isoTime(row.revokedAt)} (ignored by the server)`);
		let plain: string | null = null;
		try {
			if (!key) throw new Error('no key');
			plain = decryptToken(row.ciphertext, row.iv, key, row.lichessId).token;
			io.out('decrypts with the current key: ok');
		} catch {
			problems++;
			io.out(
				'decrypts with the current key: failed (wrong ORGANIZER_TOKEN_KEY, or the row was moved)'
			);
		}
		if (remote && plain !== null) {
			try {
				const info = await testToken(remote, plain);
				if (info === null) {
					problems++;
					io.out('lichess: invalid or revoked');
				} else if (info.userId !== row.lichessId) {
					problems++;
					io.out(`lichess: valid, but it belongs to ${info.userId}`);
				} else {
					const { missing } = scopeProblems(info.scopes);
					if (missing.length > 0) problems++;
					io.out(
						missing.length > 0
							? `lichess: valid, missing scope(s) ${missing.join(', ')}`
							: 'lichess: valid'
					);
				}
			} catch (error) {
				problems++;
				io.out(`lichess: ${error instanceof RemoteError ? error.message : 'check failed'}`);
			}
		}
	}
	return problems === 0 ? 0 : 1;
}

async function revoke(run: Run, alsoLichess: boolean): Promise<number> {
	const { db, env, io, now } = run;
	const rows = db.select().from(organizerToken).all();
	if (rows.length === 0) {
		io.out('no organizer token stored: nothing to revoke here');
		io.out(`If a token still exists at Lichess, delete it at ${TOKEN_MANAGEMENT_URL}`);
		return 0;
	}
	let outcome: 'not requested' | 'revoked' | 'failed' = 'not requested';
	if (alsoLichess) {
		const remote = remoteOf(run);
		const key = readKey(env);
		outcome = 'failed';
		if (typeof remote !== 'string' && key) {
			outcome = 'revoked';
			for (const row of rows) {
				try {
					const { token } = decryptToken(row.ciphertext, row.iv, key, row.lichessId);
					const { status: code } = await call(remote, 'token revoke', '/api/token', {
						method: 'DELETE',
						headers: { Authorization: `Bearer ${token}` }
					});
					// 401: Lichess already treats the token as dead
					if (code !== 204 && code !== 401) outcome = 'failed';
				} catch {
					outcome = 'failed';
				}
			}
		}
	}
	db.transaction(
		(tx) => {
			tx.delete(organizerToken).run();
			audit(tx, {
				at: now,
				actor: actor(),
				action: 'organizer.token.revoke',
				target: rows[0]!.lichessId,
				payload: { lichessId: rows[0]!.lichessId, rows: rows.length, lichess: outcome }
			});
		},
		{ behavior: 'immediate' }
	);
	io.out(`organizer token removed from the portal (${rows.length} row(s))`);
	if (outcome === 'revoked') io.out('the token was also revoked at Lichess');
	if (outcome !== 'revoked') {
		if (outcome === 'failed') io.err('error: Lichess did not confirm the revocation');
		io.out(
			`The portal keeps no other copy. Revoke the token at Lichess as the organizer account: ${TOKEN_MANAGEMENT_URL} (delete the entry).`
		);
	}
	return outcome === 'failed' ? 1 : 0;
}

const FLAGS: Record<string, string> = {
	'set-token': '--prompt',
	status: '--online',
	revoke: '--also-lichess'
};

/**
 * `portal organizer set-token | status | revoke`. The same guards as `portal admin`: not root, the
 * database must exist and belong to the caller, and the SQLite file is opened beside the running
 * server (WAL; the provider reads the row on every use, so no restart). Exit codes: 0 done,
 * 1 refused or a failed check, 2 bad usage, environment or an unreachable Lichess. Nothing printed
 * contains the token or the key.
 */
export async function runOrganizer(
	argv: readonly string[],
	io: PortalIo,
	source: TokenSource,
	options: OrganizerOptions = {}
): Promise<number> {
	const env = options.env ?? process.env;
	const args = argv[0] === '--' ? argv.slice(1) : argv;
	const [area, command, ...flags] = args;
	const flag = command === undefined ? undefined : FLAGS[command];
	if (area !== 'organizer' || flag === undefined || flags.some((given) => given !== flag)) {
		// the offending argument is never echoed: it could be the token
		io.err(USAGE);
		return 2;
	}
	const handed = FORBIDDEN_ENV.find((name) => env[name] !== undefined);
	if (handed) {
		io.err(`refused: the token is read from stdin only; unset ${handed}`);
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
		const run: Run = {
			db,
			env,
			io,
			now: options.now ?? Date.now(),
			fetch: options.fetch ?? fetch,
			allowInsecure: options.allowInsecureBaseUrl ?? false,
			source
		};
		const on = flags.length > 0;
		if (command === 'set-token') return await setToken(run, on);
		if (command === 'status') return await status(run, on);
		return await revoke(run, on);
	} catch (error) {
		const detail = safeErrorMessage(error);
		io.err(`error: ${detail}`);
		if (/no such table/i.test(detail))
			io.err('hint: run the migrations first (bun run db:migrate)');
		return 2;
	} finally {
		db.$client.close();
	}
}
