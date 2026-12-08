import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditLog, organizerToken } from '../../src/lib/server/db/schema.ts';
import { GENESIS_HASH } from '../../src/lib/server/standings/audit.ts';
import { EnvKeyOrganizerTokenProvider, parseTokenKey } from '../../src/lib/server/lichess/token.ts';
import {
	DAY,
	KEY_B64,
	ORGANIZER,
	OTHER_KEY_B64,
	OTHER_TOKEN,
	T0,
	TOKEN,
	harness,
	type Harness
} from './support.ts';

let h: Harness;
/** Everything every command printed in a test, to grep for secrets at the end. */
let printed: string[];

beforeEach(() => {
	h = harness();
	printed = [];
});
afterEach(() => h.cleanup());

async function run(...args: Parameters<Harness['run']>) {
	const result = await h.run(...args);
	printed.push(result.all);
	return result;
}

const setToken = (stdin = TOKEN) => run(['organizer', 'set-token'], { stdin: `${stdin}\n` });
const rows = () => h.server.select().from(organizerToken).all();
const audits = () => h.server.select().from(auditLog).all();
const provider = (keyB64 = KEY_B64) =>
	new EnvKeyOrganizerTokenProvider(h.server, parseTokenKey(keyB64), () => T0);

function expectNoSecrets(): void {
	const everything = [
		...printed,
		JSON.stringify(audits()),
		...h.lichess.calls.filter((call) => call.path !== '/api/token/test').map((c) => c.path)
	].join('\n');
	expect(everything).not.toContain(TOKEN);
	expect(everything).not.toContain(OTHER_TOKEN);
	expect(everything).not.toContain(KEY_B64);
	expect(everything).not.toContain(OTHER_KEY_B64);
	expect(JSON.stringify(rows())).not.toContain(TOKEN);
}

describe('organizer set-token', () => {
	it('stores the sealed token, prints id, scopes and expiry only, and audits without the token', async () => {
		const result = await setToken();
		expect(result.status, result.all).toBe(0);
		expect(result.out).toContain(ORGANIZER);
		expect(result.out).toContain('tournament:write, team:lead, team:read');
		expect(result.out).toContain(new Date(T0 + 300 * DAY).toISOString());
		const [row] = rows();
		expect(row).toMatchObject({
			lichessId: ORGANIZER,
			scopes: ['tournament:write', 'team:lead', 'team:read'],
			expiresAt: T0 + 300 * DAY,
			createdAt: T0,
			revokedAt: null
		});
		expect(audits()).toHaveLength(1);
		expect(audits()[0]).toMatchObject({
			action: 'organizer.token.set',
			target: ORGANIZER,
			payload: {
				lichessId: ORGANIZER,
				scopes: ['tournament:write', 'team:lead', 'team:read'],
				replaced: 0
			}
		});
		expect(audits()[0]!.prevHash).toBe(GENESIS_HASH);
		// the token went to the Lichess token test only, in the body, never in a URL
		expect(h.lichess.calls.find((call) => call.path === '/api/token/test')?.body).toBe(TOKEN);
		expect(h.lichess.calls.some((call) => call.auth !== undefined)).toBe(false);
		expectNoSecrets();
	});

	it('is read back by the provider and decrypts to the same token', async () => {
		await setToken();
		const state = await provider().current();
		expect(state).toMatchObject({
			status: 'valid',
			credential: { token: TOKEN, lichessId: ORGANIZER }
		});
	});

	it('is idempotent: running it twice leaves one row and a new audit entry', async () => {
		await setToken();
		const again = await run(['organizer', 'set-token'], { stdin: TOKEN }, { now: T0 + 1000 });
		expect(again.status).toBe(0);
		expect(rows()).toHaveLength(1);
		expect(audits().map((row) => row.action)).toEqual([
			'organizer.token.set',
			'organizer.token.set'
		]);
		expect(audits()[1]!.payload).toMatchObject({ replaced: 1 });
		expectNoSecrets();
	});

	it('a rotation replaces the row and a running provider picks the new token up without restart', async () => {
		const running = provider();
		expect(await running.current()).toEqual({ status: 'absent' });
		await setToken();
		expect(await running.current()).toMatchObject({ credential: { token: TOKEN } });
		h.lichess.tokens.set(OTHER_TOKEN, {
			userId: ORGANIZER,
			scopes: 'tournament:write,team:lead',
			expires: null
		});
		const rotated = await run(
			['organizer', 'set-token'],
			{ stdin: OTHER_TOKEN },
			{ now: T0 + 5 }
		);
		expect(rotated.status, rotated.all).toBe(0);
		expect(rotated.out).toContain('expiry: none reported');
		expect(rows()).toHaveLength(1);
		expect(await running.current()).toMatchObject({
			status: 'valid',
			credential: { token: OTHER_TOKEN, scopes: ['tournament:write', 'team:lead'] }
		});
		expectNoSecrets();
	});

	describe('scope matrix', () => {
		const withScopes = (scopes: string) =>
			h.lichess.tokens.set(TOKEN, { userId: ORGANIZER, scopes, expires: null });

		it('refuses a token without tournament:write', async () => {
			withScopes('team:lead,team:read');
			const result = await setToken();
			expect(result.status).toBe(1);
			expect(result.err).toContain('lacks the scope(s) tournament:write');
			expect(result.err).toContain('scopes[]=tournament:write');
			expect(rows()).toHaveLength(0);
			expect(audits()).toHaveLength(0);
		});

		it('refuses a token without team:lead', async () => {
			withScopes('tournament:write,team:read');
			const result = await setToken();
			expect(result.status).toBe(1);
			expect(result.err).toContain('lacks the scope(s) team:lead');
			expect(rows()).toHaveLength(0);
		});

		it('refuses a token with no scopes at all', async () => {
			withScopes('');
			const result = await setToken();
			expect(result.err).toContain('tournament:write, team:lead');
			expect(rows()).toHaveLength(0);
		});

		it('accepts the two required scopes alone and msg:write without a warning', async () => {
			withScopes('tournament:write,team:lead,msg:write');
			const result = await setToken();
			expect(result.status).toBe(0);
			expect(result.err).toBe('');
		});

		it('warns about an extra scope such as email:read but stores the token', async () => {
			withScopes('tournament:write,team:lead,email:read');
			const result = await setToken();
			expect(result.status).toBe(0);
			expect(result.err).toContain('extra scope email:read');
			expect(rows()[0]!.scopes).toContain('email:read');
		});
	});

	it('refuses a token of another account', async () => {
		h.lichess.tokens.set(TOKEN, {
			userId: 'someone-else',
			scopes: 'tournament:write,team:lead'
		});
		const result = await setToken();
		expect(result.status).toBe(1);
		expect(result.err).toContain('belongs to someone-else');
		expect(rows()).toHaveLength(0);
	});

	it('refuses a token Lichess does not know', async () => {
		h.lichess.tokens.clear();
		const result = await setToken();
		expect(result.status).toBe(1);
		expect(result.err).toContain('invalid or revoked');
	});

	it('refuses an already expired token', async () => {
		h.lichess.tokens.set(TOKEN, {
			userId: ORGANIZER,
			scopes: 'tournament:write,team:lead',
			expires: T0 - 1
		});
		expect((await setToken()).err).toContain('already expired');
		expect(rows()).toHaveLength(0);
	});

	it.each([{ disabled: true }, { tosViolation: true }])(
		'refuses a closed or flagged account %o',
		async (flag) => {
			h.lichess.user = { id: ORGANIZER, username: 'Arena-Org', ...flag };
			const result = await setToken();
			expect(result.status).toBe(1);
			expect(result.err).toContain('closed or flagged');
			expect(rows()).toHaveLength(0);
		}
	);

	it('refuses an account that is not a leader of the team', async () => {
		h.lichess.leaders = ['someone-else'];
		const result = await setToken();
		expect(result.status).toBe(1);
		expect(result.err).toContain('not a leader of the team chess-arena');
		expect(rows()).toHaveLength(0);
	});

	it('refuses when LICHESS_ORGANIZER_ID, LICHESS_TEAM_ID or the key are missing or wrong', async () => {
		const without = (name: string, value?: string) => ({ ...h.env, [name]: value });
		for (const env of [
			without('LICHESS_ORGANIZER_ID'),
			without('LICHESS_TEAM_ID'),
			without('ORGANIZER_TOKEN_KEY', 'short'),
			without('LICHESS_BASE_URL', 'http://lichess.test')
		]) {
			const result = await run(['organizer', 'set-token'], { stdin: TOKEN }, { env });
			expect(result.status).toBe(2);
			expect(result.err).toContain('refused:');
		}
		expect(h.lichess.calls).toHaveLength(0);
		expect(rows()).toHaveLength(0);
	});

	it('reports an unreachable or rate limiting Lichess and stores nothing', async () => {
		h.lichess.fail = 'network';
		const down = await setToken();
		expect(down.status).toBe(2);
		expect(down.err).toContain('cannot reach Lichess');
		h.lichess.fail = '429';
		expect((await setToken()).err).toContain('429');
		expect(rows()).toHaveLength(0);
		expectNoSecrets();
	});

	describe('the token only comes from stdin', () => {
		it('refuses the token as an argument, without echoing it', async () => {
			for (const args of [
				['organizer', 'set-token', TOKEN],
				['organizer', 'set-token', '--token', TOKEN],
				['organizer', 'set-token', `--token=${TOKEN}`]
			]) {
				const result = await run(args, { stdin: TOKEN });
				expect(result.status).toBe(2);
				expect(result.err).toContain('usage: portal organizer');
			}
			expect(h.lichess.calls).toHaveLength(0);
			expectNoSecrets();
		});

		it.each(['ORGANIZER_TOKEN', 'LICHESS_TOKEN', 'LICHESS_API_TOKEN'])(
			'refuses when %s is set in the environment',
			async (name) => {
				const result = await run(
					['organizer', 'set-token'],
					{ stdin: TOKEN },
					{ env: { ...h.env, [name]: TOKEN } }
				);
				expect(result.status).toBe(2);
				expect(result.err).toContain(`unset ${name}`);
				expect(result.all).not.toContain(TOKEN);
				expect(h.lichess.calls).toHaveLength(0);
			}
		);

		it('refuses a terminal on stdin unless --prompt, and then reads the hidden prompt', async () => {
			const refused = await run(['organizer', 'set-token'], { tty: true, typed: TOKEN });
			expect(refused.status).toBe(1);
			expect(refused.err).toContain('stdin is a terminal');
			expect(h.lichess.calls).toHaveLength(0);
			const prompted = await run(['organizer', 'set-token', '--prompt'], {
				tty: true,
				typed: `  ${TOKEN}  `
			});
			expect(prompted.status, prompted.all).toBe(0);
			expect(rows()).toHaveLength(1);
			expectNoSecrets();
		});

		it.each(['', '  \n', 'not-a-token', `${TOKEN} extra`, 'lip_short'])(
			'refuses empty or badly shaped input %j',
			async (stdin) => {
				const result = await run(['organizer', 'set-token'], { stdin });
				expect(result.status).toBe(1);
				expect(result.err).toMatch(/no token on stdin|does not look like/);
				expect(result.all).not.toContain('lip_short');
				expect(h.lichess.calls).toHaveLength(0);
			}
		);
	});

	it('follows the admin CLI guards: not root, not another user, database must exist', async () => {
		const root = await run(['organizer', 'set-token'], { stdin: TOKEN }, { uid: 0 });
		expect(root.status).toBe(2);
		expect(root.err).toContain('as root');
		const foreign = await run(['organizer', 'set-token'], { stdin: TOKEN }, { uid: 987_654 });
		expect(foreign.status).toBe(2);
		expect(foreign.err).toContain('belongs to uid');
		const missing = await run(
			['organizer', 'set-token'],
			{ stdin: TOKEN },
			{ env: { ...h.env, DATABASE_PATH: `${h.dir}/none.db` } }
		);
		expect(missing.status).toBe(2);
		expect(missing.err).toContain('does not exist');
		expect(h.lichess.calls).toHaveLength(0);
	});
});

describe('sealing', () => {
	it('binds the ciphertext to the Lichess id: a row moved to another id does not decrypt', async () => {
		await setToken();
		h.server.update(organizerToken).set({ lichessId: 'someone-else' }).run();
		expect(await provider().current()).toEqual({
			status: 'undecryptable',
			lichessId: 'someone-else'
		});
		const status = await run(['organizer', 'status']);
		expect(status.status).toBe(1);
		expect(status.out).toContain('decrypts with the current key: failed');
	});
});

describe('organizer status', () => {
	it('says when nothing is stored', async () => {
		const result = await run(['organizer', 'status']);
		expect(result.status).toBe(1);
		expect(result.out).toContain('no organizer token stored');
	});

	it('shows id, scopes, age, expiry and that it decrypts, never the token', async () => {
		await setToken();
		const result = await run(['organizer', 'status'], {}, { now: T0 + 2 * DAY });
		expect(result.status, result.all).toBe(0);
		expect(result.out).toContain(`organizer: ${ORGANIZER}`);
		expect(result.out).toContain('scopes: tournament:write, team:lead, team:read');
		expect(result.out).toContain('2 days ago');
		expect(result.out).toContain('298 days left');
		expect(result.out).toContain('decrypts with the current key: ok');
		expect(result.out).not.toContain('warning');
		expect(h.lichess.calls.filter((call) => call.path !== '/api/token/test')).toHaveLength(2);
		expect(h.lichess.calls.filter((call) => call.path === '/api/token/test')).toHaveLength(1);
		expectNoSecrets();
	});

	it('warns below 30 days and flags an expired token', async () => {
		await setToken();
		const soon = await run(['organizer', 'status'], {}, { now: T0 + 280 * DAY });
		expect(soon.out).toContain('warning: expires in less than 30 days');
		expect(soon.status).toBe(0);
		const late = await run(['organizer', 'status'], {}, { now: T0 + 301 * DAY });
		expect(late.out).toContain('EXPIRED');
		expect(late.status).toBe(1);
	});

	it('--online asks Lichess and reports valid, revoked and a changed scope set', async () => {
		await setToken();
		const calls = h.lichess.calls.length;
		const ok = await run(['organizer', 'status', '--online']);
		expect(ok.out).toContain('lichess: valid');
		expect(h.lichess.calls).toHaveLength(calls + 1);
		h.lichess.tokens.set(TOKEN, { userId: ORGANIZER, scopes: 'team:lead', expires: null });
		const narrowed = await run(['organizer', 'status', '--online']);
		expect(narrowed.out).toContain('missing scope(s) tournament:write');
		expect(narrowed.status).toBe(1);
		h.lichess.tokens.set(TOKEN, null);
		const dead = await run(['organizer', 'status', '--online']);
		expect(dead.out).toContain('lichess: invalid or revoked');
		expect(dead.status).toBe(1);
		expectNoSecrets();
	});

	it('a wrong key: status says failed and set-token can overwrite the row', async () => {
		await setToken();
		const wrong = { ...h.env, ORGANIZER_TOKEN_KEY: OTHER_KEY_B64 };
		const status = await run(['organizer', 'status'], {}, { env: wrong });
		expect(status.status).toBe(1);
		expect(status.out).toContain('decrypts with the current key: failed');
		expect(await provider(OTHER_KEY_B64).current()).toMatchObject({ status: 'undecryptable' });
		const online = await run(['organizer', 'status', '--online'], {}, { env: wrong });
		expect(online.out).not.toContain('lichess:');
		const overwrite = await run(['organizer', 'set-token'], { stdin: TOKEN }, { env: wrong });
		expect(overwrite.status, overwrite.all).toBe(0);
		expect(rows()).toHaveLength(1);
		expect(await provider(OTHER_KEY_B64).current()).toMatchObject({
			status: 'valid',
			credential: { token: TOKEN }
		});
		expect(await provider(KEY_B64).current()).toMatchObject({ status: 'undecryptable' });
		expectNoSecrets();
	});
});

describe('organizer revoke', () => {
	it('deletes the row, audits it and says how to revoke the token at Lichess', async () => {
		await setToken();
		const result = await run(['organizer', 'revoke'], {}, { now: T0 + 10 });
		expect(result.status, result.all).toBe(0);
		expect(rows()).toHaveLength(0);
		expect(result.out).toContain('https://lichess.org/account/oauth/token');
		expect(audits().at(-1)).toMatchObject({
			action: 'organizer.token.revoke',
			target: ORGANIZER,
			payload: { rows: 1, lichess: 'not requested' }
		});
		expect(h.lichess.revoked).toEqual([]);
		expect(await provider().current()).toEqual({ status: 'absent' });
		expect(audits().at(-1)!.prevHash).toBe(audits()[0]!.hash);
		expectNoSecrets();
	});

	it('--also-lichess revokes the stored token at Lichess with the token itself', async () => {
		await setToken();
		const result = await run(['organizer', 'revoke', '--also-lichess']);
		expect(result.status, result.all).toBe(0);
		expect(result.out).toContain('also revoked at Lichess');
		expect(h.lichess.revoked).toEqual([TOKEN]);
		expect(rows()).toHaveLength(0);
		expect(audits().at(-1)!.payload).toMatchObject({ lichess: 'revoked' });
		expectNoSecrets();
	});

	it('--also-lichess with the wrong key removes the row and reports the failure', async () => {
		await setToken();
		const result = await run(
			['organizer', 'revoke', '--also-lichess'],
			{},
			{ env: { ...h.env, ORGANIZER_TOKEN_KEY: OTHER_KEY_B64 } }
		);
		expect(result.status).toBe(1);
		expect(result.err).toContain('did not confirm');
		expect(result.out).toContain('Revoke the token at Lichess');
		expect(rows()).toHaveLength(0);
		expect(h.lichess.revoked).toEqual([]);
		expect(audits().at(-1)!.payload).toMatchObject({ lichess: 'failed' });
	});

	it('with nothing stored it changes nothing', async () => {
		const result = await run(['organizer', 'revoke']);
		expect(result.status).toBe(0);
		expect(audits()).toHaveLength(0);
	});
});

describe('usage', () => {
	it.each([
		['organizer'],
		['organizer', 'unknown'],
		['organizer', 'status', '--prompt'],
		['organizer', 'revoke', '--online'],
		['organizer', 'status', 'extra']
	])('rejects %j', async (...args) => {
		const result = await run(args);
		expect(result.status).toBe(2);
		expect(result.err).toContain('usage: portal organizer');
	});
});

describe('the script', () => {
	it('runs under node next to the open server database and never echoes an argument', () => {
		const node = (args: string[], input = '') =>
			spawnSync(process.execPath, ['scripts/portal.ts', ...args], {
				env: { PATH: process.env.PATH, ...h.env },
				input,
				encoding: 'utf8'
			});
		const status = node(['organizer', 'status']);
		expect(status.status, status.stderr).toBe(1);
		expect(status.stdout).toContain('no organizer token stored');
		const argument = node(['organizer', 'set-token', TOKEN], TOKEN);
		expect(argument.status).toBe(2);
		expect(argument.stdout + argument.stderr).not.toContain(TOKEN);
		const empty = node(['organizer', 'set-token'], '');
		expect(empty.status).toBe(1);
		expect(empty.stderr).toContain('no token on stdin');
	});
});
