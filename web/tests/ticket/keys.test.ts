import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuthConfigError } from '../../src/lib/server/auth/config.ts';
import { parseSigningKey, ticketKeys } from '../../src/lib/server/ticket/keys.ts';
import { writeTicketKeys } from './fixture.ts';

const PRODUCTION = { NODE_ENV: 'production' };

/** The error `run` throws: an `AuthConfigError` that never carries the key material. */
function configError(run: () => unknown, ...secrets: string[]): string {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(AuthConfigError);
		const message = (error as Error).message;
		for (const secret of secrets.map((s) => s.trim().slice(0, 24)).filter(Boolean)) {
			expect(message).not.toContain(secret);
		}
		return message;
	}
	throw new Error('expected an AuthConfigError');
}

describe('parseSigningKey', () => {
	it('reads a PKCS#8 PEM and arena hex (seed, then the public key that matches it)', () => {
		const pem = 'MC4CAQAwBQYDK2VwBCIEILTL+0PfTOIQcn2VPkpxMwf6Gbt9n4UEFDjZ4RuUKjd0';
		const key = parseSigningKey(
			`-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----\n`
		);
		expect(key.asymmetricKeyType).toBe('ed25519');
		const hex =
			'B4CBFB43DF4CE210727D953E4A713307FA19BB7D9F85041438D9E11B942A37741EB9DBBBBC047C03FD70604E0071F0987E16B28B757225C11F00415D0E20B1A2';
		expect(parseSigningKey(`${hex}\n`).asymmetricKeyType).toBe('ed25519');
	});

	it('refuses a mismatched public half, another key type and garbage without echoing them', () => {
		const mismatched = `${'11'.repeat(32)}${'22'.repeat(32)}`;
		const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 })
			.privateKey.export({ format: 'pem', type: 'pkcs8' })
			.toString();
		for (const bad of [mismatched, rsa, 'not a key', '']) {
			expect(configError(() => parseSigningKey(bad), bad)).toMatch(/ARENA_TICKET_KEY_FILE/);
		}
	});
});

describe('ticketKeys', () => {
	it('loads the kid, the signing key and the device key', () => {
		const files = writeTicketKeys();
		const keys = ticketKeys({ ...PRODUCTION, ...files.env });
		expect(keys.kid).toBe('portal-test');
		expect(keys.signingKey.asymmetricKeyType).toBe('ed25519');
		expect(keys.deviceKey.toString()).toBe(
			readFileSync(files.env.DEVICE_HASH_KEY_FILE, 'utf8').trim()
		);
		// read once per configuration
		expect(ticketKeys({ ...PRODUCTION, ...files.env })).toBe(keys);
	});

	it('refuses a key file open to group or others in production only', () => {
		const files = writeTicketKeys(0o644);
		const secret = readFileSync(files.env.ARENA_TICKET_KEY_FILE, 'utf8');
		expect(configError(() => ticketKeys({ ...PRODUCTION, ...files.env }), secret)).toMatch(
			/ARENA_TICKET_KEY_FILE.*chmod 600/
		);
		chmodSync(files.env.ARENA_TICKET_KEY_FILE, 0o600);
		expect(configError(() => ticketKeys({ ...PRODUCTION, ...files.env }))).toMatch(
			/DEVICE_HASH_KEY_FILE.*chmod 600/
		);
		expect(ticketKeys({ NODE_ENV: 'development', ...files.env }).kid).toBe('portal-test');
	});

	it.each([
		['no kid', { ARENA_TICKET_KID: undefined }, 'ARENA_TICKET_KID'],
		['a kid arena refuses', { ARENA_TICKET_KID: 'portal 1' }, 'ARENA_TICKET_KID'],
		['a kid over 64 characters', { ARENA_TICKET_KID: 'k'.repeat(65) }, 'ARENA_TICKET_KID'],
		['no key file', { ARENA_TICKET_KEY_FILE: undefined }, 'ARENA_TICKET_KEY_FILE'],
		[
			'a missing key file',
			{ ARENA_TICKET_KEY_FILE: '/nonexistent/key' },
			'ARENA_TICKET_KEY_FILE'
		],
		['no device key file', { DEVICE_HASH_KEY_FILE: undefined }, 'DEVICE_HASH_KEY_FILE']
	])('refuses %s', (_name, override, mention) => {
		const files = writeTicketKeys();
		expect(
			configError(() => ticketKeys({ ...PRODUCTION, ...files.env, ...override }))
		).toContain(mention);
	});

	it('refuses a folder and a short device key', () => {
		const files = writeTicketKeys();
		expect(
			configError(() => ticketKeys({ ...files.env, ARENA_TICKET_KEY_FILE: files.dir }))
		).toMatch(/ARENA_TICKET_KEY_FILE must name a regular file/);
		const short = path.join(files.dir, 'short.key');
		writeFileSync(short, 'too-short', { mode: 0o600 });
		expect(
			configError(
				() => ticketKeys({ ...files.env, DEVICE_HASH_KEY_FILE: short }),
				'too-short'
			)
		).toMatch(/DEVICE_HASH_KEY_FILE must hold at least 32 bytes/);
	});
});
