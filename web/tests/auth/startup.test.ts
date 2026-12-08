import { describe, expect, it } from 'vitest';
import { AuthConfigError } from '../../src/lib/server/auth/config.ts';
import { assertStartup } from '../../src/lib/server/auth/startup.ts';
import { writeTicketKeys } from '../ticket/fixture.ts';

const TICKET = writeTicketKeys();
const OPEN_TICKET = writeTicketKeys(0o640);

const GOOD = {
	NODE_ENV: 'production',
	ORIGIN: 'https://chess.example.org',
	HOST: '127.0.0.1',
	ADDRESS_HEADER: 'CF-Connecting-IP',
	ADMIN_USER_IDS: '1,900',
	MAIL_TRANSPORT: 'smtp',
	SMTP_HOST: 'smtp.example.org',
	MAIL_FROM: 'Chess Arena <no-reply@chess.example.org>',
	ADMIN_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
	ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
	ACCESS_AUD: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
	...TICKET.env
};

describe('assertStartup', () => {
	it('accepts the supported production shape', () => {
		expect(() => assertStartup(GOOD)).not.toThrow();
		expect(() => assertStartup({ ...GOOD, HOST: '::1' })).not.toThrow();
		expect(() => assertStartup({ ...GOOD, ADDRESS_HEADER: 'cf-connecting-ip' })).not.toThrow();
	});

	it('also applies to an https ORIGIN outside NODE_ENV=production', () => {
		expect(() => assertStartup({ ...GOOD, NODE_ENV: undefined, HOST: '0.0.0.0' })).toThrow(
			AuthConfigError
		);
	});

	it('leaves a plain dev server alone', () => {
		expect(() => assertStartup({})).not.toThrow();
		expect(() =>
			assertStartup({
				NODE_ENV: 'development',
				ORIGIN: 'http://localhost:3003',
				HOST: '0.0.0.0'
			})
		).not.toThrow();
		expect(() => assertStartup({ NODE_ENV: 'test' })).not.toThrow();
	});

	it.each([
		['HOST unset', { HOST: undefined }, 'HOST'],
		['HOST public', { HOST: '0.0.0.0' }, 'HOST'],
		['HOST a public address', { HOST: '203.0.113.7' }, 'HOST'],
		['ADDRESS_HEADER unset', { ADDRESS_HEADER: undefined }, 'ADDRESS_HEADER'],
		['ADDRESS_HEADER another header', { ADDRESS_HEADER: 'X-Forwarded-For' }, 'ADDRESS_HEADER'],
		['XFF_DEPTH set', { XFF_DEPTH: '1' }, 'XFF_DEPTH'],
		['ORIGIN with a trailing slash', { ORIGIN: 'https://chess.example.org/' }, 'ORIGIN'],
		['ORIGIN with a path', { ORIGIN: 'https://chess.example.org/app' }, 'ORIGIN'],
		['ORIGIN in another case', { ORIGIN: 'https://Chess.Example.org' }, 'ORIGIN'],
		['ORIGIN plain http', { ORIGIN: 'http://chess.example.org' }, 'ORIGIN'],
		['a bad admin entry', { ADMIN_USER_IDS: '1,boss' }, 'ADMIN_USER_IDS'],
		['no SMTP server', { SMTP_HOST: undefined }, 'SMTP_HOST'],
		['the file outbox', { MAIL_TRANSPORT: 'file' }, 'MAIL_TRANSPORT'],
		['a bad sender', { MAIL_FROM: 'not an address' }, 'MAIL_FROM'],
		[
			'a half-configured Google sign-in',
			{ GOOGLE_CLIENT_ID: 'abc.apps.googleusercontent.com' },
			'GOOGLE_'
		],
		[
			'a bad pending sign-in limit',
			{ AUTH_MAX_PENDING_STATES: '0' },
			'AUTH_MAX_PENDING_STATES'
		],
		['no ticket key id', { ARENA_TICKET_KID: undefined }, 'ARENA_TICKET_KID'],
		['no ticket key file', { ARENA_TICKET_KEY_FILE: undefined }, 'ARENA_TICKET_KEY_FILE'],
		[
			'a ticket key open to the group',
			{ ARENA_TICKET_KEY_FILE: OPEN_TICKET.env.ARENA_TICKET_KEY_FILE },
			'ARENA_TICKET_KEY_FILE'
		],
		[
			'a device key open to the group',
			{ DEVICE_HASH_KEY_FILE: OPEN_TICKET.env.DEVICE_HASH_KEY_FILE },
			'DEVICE_HASH_KEY_FILE'
		],
		[
			'the insecure dev cookies',
			{ AUTH_INSECURE_DEV_COOKIES: 'true' },
			'AUTH_INSECURE_DEV_COOKIES'
		]
	])('refuses to start with %s', (_name, override, mention) => {
		expect(() => assertStartup({ ...GOOD, ...override })).toThrow(
			expect.objectContaining({
				name: 'AuthConfigError',
				message: expect.stringContaining(mention)
			})
		);
	});

	it('reports every problem at once', () => {
		expect(() => assertStartup({ ...GOOD, HOST: '0.0.0.0', XFF_DEPTH: '2' })).toThrow(
			/HOST.*XFF_DEPTH/
		);
	});
});
