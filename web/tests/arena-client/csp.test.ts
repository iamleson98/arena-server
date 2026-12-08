import { describe, expect, it } from 'vitest';
import { arenaEndpoints } from '../../src/lib/arena-client/pub.ts';
import { arenaConnectSources, cspDirectives } from '../../src/lib/server/http/csp.ts';

describe('arena endpoints and CSP', () => {
	it('allows the arena origin over https and wss in connect-src', () => {
		expect(arenaConnectSources('https://play.example.org')).toEqual([
			'https://play.example.org',
			'wss://play.example.org'
		]);
		expect(cspDirectives('https://play.example.org:8443')['connect-src']).toEqual([
			'self',
			'https://play.example.org:8443',
			'wss://play.example.org:8443'
		]);
	});

	it('adds nothing for an unset URL or a dev proxy path, and refuses other schemes', () => {
		expect(arenaConnectSources(undefined)).toEqual([]);
		expect(arenaConnectSources('/__arena')).toEqual([]);
		expect(() => arenaConnectSources('ftp://x')).toThrow();
	});

	it('derives socket and pub addresses from an origin or a path', () => {
		const prod = arenaEndpoints('https://play.example.org');
		expect(prod.ws).toBe('wss://play.example.org/ws');
		expect(prod.watch).toBe('wss://play.example.org/watch');
		expect(prod.pub('live')).toBe('https://play.example.org/pub/v1/live');
		const dev = arenaEndpoints('/__arena', 'http://127.0.0.1:3003/play');
		expect(dev.ws).toBe('ws://127.0.0.1:3003/__arena/ws');
		expect(dev.pub('games/aB3dE5gH')).toBe(
			'http://127.0.0.1:3003/__arena/pub/v1/games/aB3dE5gH'
		);
	});
});
