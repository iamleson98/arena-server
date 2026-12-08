import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { runOrganizer, type TokenSource } from '../../src/lib/server/organizer/token-admin.ts';

export const T0 = 1_800_000_000_000;
export const DAY = 86_400_000;
export const TOKEN = 'lip_' + 'a1B2c3D4'.repeat(3); // synthetic, built at runtime
export const OTHER_TOKEN = 'lip_' + 'z9Y8x7W6'.repeat(3); // synthetic
export const KEY_B64 = Buffer.alloc(32, 9).toString('base64');
export const OTHER_KEY_B64 = Buffer.alloc(32, 5).toString('base64');
export const ORGANIZER = 'arena-org';
export const TEAM = 'chess-arena';

export interface FakeLichess {
	/** token -> its test-endpoint entry (`null` = invalid token) */
	tokens: Map<string, { userId: string; scopes: string; expires?: number | null } | null>;
	user: Record<string, unknown>;
	leaders: string[];
	revoked: string[];
	calls: { method: string; path: string; body: string; auth: string | undefined }[];
	fail?: 'network' | '429';
}

export function fakeLichess(): FakeLichess {
	return {
		tokens: new Map([
			[
				TOKEN,
				{
					userId: 'Arena-Org',
					scopes: 'tournament:write,team:lead,team:read',
					expires: T0 + 300 * DAY
				}
			]
		]),
		user: { id: ORGANIZER, username: 'Arena-Org' },
		leaders: [ORGANIZER],
		revoked: [],
		calls: []
	};
}

export function fetchFor(lichess: FakeLichess): typeof fetch {
	return (async (input: URL | RequestInfo, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		const headers = new Headers(init?.headers);
		const body = typeof init?.body === 'string' ? init.body : '';
		lichess.calls.push({
			method,
			path: url.pathname,
			body,
			auth: headers.get('authorization') ?? undefined
		});
		if (init?.redirect !== 'error') throw new Error('every call must refuse redirects');
		if (lichess.fail === 'network') throw new TypeError('connect ECONNREFUSED');
		if (lichess.fail === '429') return new Response('', { status: 429 });
		const json = (value: unknown, status = 200) =>
			new Response(JSON.stringify(value), { status });
		if (url.pathname === '/api/token/test' && method === 'POST') {
			return json({ [body]: lichess.tokens.get(body) ?? null });
		}
		if (url.pathname === '/api/token' && method === 'DELETE') {
			const bearer = headers.get('authorization')?.replace('Bearer ', '') ?? '';
			lichess.revoked.push(bearer);
			lichess.tokens.set(bearer, null);
			return new Response(null, { status: 204 });
		}
		if (url.pathname === `/api/user/${ORGANIZER}`) return json(lichess.user);
		if (url.pathname === `/api/team/${TEAM}`) {
			return json({ id: TEAM, leaders: lichess.leaders.map((id) => ({ id, name: id })) });
		}
		return json({}, 404);
	}) as typeof fetch;
}

export interface Harness {
	dir: string;
	file: string;
	/** the running server's own connection to the same file */
	server: Db;
	lichess: FakeLichess;
	env: Record<string, string | undefined>;
	run(
		args: string[],
		input?: { stdin?: string; tty?: boolean; typed?: string },
		overrides?: { env?: Record<string, string | undefined>; now?: number; uid?: number }
	): Promise<{ status: number; out: string; err: string; all: string }>;
	cleanup(): void;
}

export function harness(): Harness {
	const dir = mkdtempSync(path.join(tmpdir(), 'organizer-token-'));
	const file = path.join(dir, 'arena.db');
	const server = openDatabase(file);
	migrateDb(server);
	const lichess = fakeLichess();
	const env = {
		DATABASE_PATH: file,
		ORGANIZER_TOKEN_KEY: KEY_B64,
		LICHESS_ORGANIZER_ID: ORGANIZER,
		LICHESS_TEAM_ID: TEAM,
		LICHESS_BASE_URL: 'https://lichess.test',
		LICHESS_USER_AGENT: 'chess-arena-test'
	};
	return {
		dir,
		file,
		server,
		lichess,
		env,
		async run(args, input = {}, overrides = {}) {
			const out: string[] = [];
			const err: string[] = [];
			const source: TokenSource = {
				isTty: input.tty ?? false,
				read: async () => input.stdin ?? '',
				prompt: async () => input.typed ?? ''
			};
			const status = await runOrganizer(
				args,
				{ out: (line) => out.push(line), err: (line) => err.push(line) },
				source,
				{
					env: overrides.env ?? env,
					now: overrides.now ?? T0,
					uid: overrides.uid,
					fetch: fetchFor(lichess)
				}
			);
			return {
				status,
				out: out.join('\n'),
				err: err.join('\n'),
				all: [...out, ...err].join('\n')
			};
		},
		cleanup() {
			server.$client.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
}
