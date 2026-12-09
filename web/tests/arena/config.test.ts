import { describe, expect, it } from 'vitest';
import {
	isLoopbackHost,
	parseArenaApiUrl,
	readArenaApiConfig
} from '../../src/lib/server/arena/config.ts';
import { ArenaConfigError } from '../../src/lib/server/arena/errors.ts';
import { KEY } from './fixtures.ts';

/** Key files by path; every file has mode `mode`. */
const files = (content: Record<string, string>, mode = 0o100600) => ({
	read(file: string) {
		if (!(file in content)) throw new Error('ENOENT');
		return content[file];
	},
	mode(file: string) {
		if (!(file in content)) throw new Error('ENOENT');
		return mode;
	}
});

describe('arena API config', () => {
	it('accepts http on loopback only, https anywhere', () => {
		expect(parseArenaApiUrl('http://127.0.0.1:4191/')).toBe('http://127.0.0.1:4191');
		expect(parseArenaApiUrl('http://localhost:4191')).toBe('http://localhost:4191');
		expect(parseArenaApiUrl('http://[::1]:4191')).toBe('http://[::1]:4191');
		expect(parseArenaApiUrl('https://arena.internal/prefix/')).toBe(
			'https://arena.internal/prefix'
		);
		for (const bad of [
			'http://10.0.0.5:4191',
			'http://127.0.0.1.evil.test',
			'http://localhost.evil.test',
			'ftp://127.0.0.1',
			'not a url'
		]) {
			expect(() => parseArenaApiUrl(bad), bad).toThrow(ArenaConfigError);
		}
	});

	it('refuses credentials, a query or a fragment in the URL', () => {
		for (const bad of [
			'https://user:pw@arena.internal',
			'https://arena.internal/?key=x',
			'https://arena.internal/#x'
		]) {
			expect(() => parseArenaApiUrl(bad), bad).toThrow(ArenaConfigError);
		}
	});

	it('knows loopback addresses', () => {
		expect(isLoopbackHost('127.255.0.1')).toBe(true);
		expect(isLoopbackHost('128.0.0.1')).toBe(false);
		expect(isLoopbackHost('127.0.0.256')).toBe(false);
	});

	it('reads and trims the key file once', () => {
		const config = readArenaApiConfig(
			{ ARENA_API_URL: 'http://127.0.0.1:4191', ARENA_API_KEY_FILE: '/k' },
			files({ '/k': `${KEY}\n` })
		);
		expect(config).toEqual({ baseUrl: 'http://127.0.0.1:4191', key: KEY });
	});

	it('refuses a key file open to group or others in production only', () => {
		const env = { ARENA_API_URL: 'http://127.0.0.1:4191', ARENA_API_KEY_FILE: '/k' };
		const loose = files({ '/k': KEY }, 0o100640);
		expect(readArenaApiConfig(env, loose).key).toBe(KEY);
		expect(() => readArenaApiConfig({ ...env, NODE_ENV: 'production' }, loose)).toThrow(
			/chmod 600/
		);
		expect(
			readArenaApiConfig({ ...env, NODE_ENV: 'production' }, files({ '/k': KEY })).key
		).toBe(KEY);
	});

	it('fails without the variables, with an unreadable or a weak key, never echoing it', () => {
		const env = { ARENA_API_URL: 'http://127.0.0.1:4191', ARENA_API_KEY_FILE: '/k' };
		expect(() => readArenaApiConfig({}, files({}))).toThrow(
			/ARENA_API_URL and ARENA_API_KEY_FILE/
		);
		expect(() => readArenaApiConfig(env, files({}))).toThrow(/cannot be read/);
		const short = 'short-secret-value';
		const error = (() => {
			try {
				readArenaApiConfig(env, files({ '/k': short }));
			} catch (e) {
				return e as Error;
			}
		})();
		expect(error).toBeInstanceOf(ArenaConfigError);
		expect(error?.message).not.toContain(short);
		expect(() => readArenaApiConfig(env, files({ '/k': `${KEY} with spaces` }))).toThrow(
			ArenaConfigError
		);
	});
});
