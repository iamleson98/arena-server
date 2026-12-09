import { vi } from 'vitest';
import { createArenaClient, type ArenaClient } from '../../src/lib/server/arena/client.ts';
import { ArenaLane, type LaneOptions } from '../../src/lib/server/arena/lane.ts';

// Handwritten arena answers in the exact wire shapes of `rest.rs` (`games/{id}`, a feed item with
// `moves=1`): user ids are strings, `rating.w`/`rating.b` are `null` unless applied.

export const KEY = 'k'.repeat(40);
export const CONFIG = { baseUrl: 'http://127.0.0.1:4191', key: KEY };

/** A 4-ply blitz game at `seq`; ids are `g` plus the seq in base 10, padded to 8. */
export function gameJson(seq: number, overrides: Record<string, unknown> = {}) {
	return {
		id: `g${String(seq).padStart(7, '0')}`,
		w: '1',
		b: '2',
		init: 18_000,
		inc: 0,
		rated: true,
		perf: 3,
		perf_name: 'blitz',
		src: 1,
		start_ms: 1_000 + seq,
		end_ms: 2_000 + seq,
		st: 'mate',
		res: '0-1',
		plies: 4,
		seq,
		rating: {
			state: 'applied',
			w: { before: 1500, rd: 500, delta: -90 },
			b: { before: 1500, rd: 500, delta: 90 }
		},
		moves: 'f2f3 e7e5 g2g4 d8h4',
		clk: [17_900, 17_800, 17_700, 17_600],
		...overrides
	};
}

export const unrated = { state: 'unrated', w: null, b: null };

export const feedPage = (games: unknown[], nextSeq: number) => ({ games, next_seq: nextSeq });

/** A contiguous feed page of valid games `from..=to`. */
export const pageOf = (from: number, to: number) => {
	const games = [];
	for (let seq = from; seq <= to; seq++) games.push(gameJson(seq));
	return feedPage(games, to);
};

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});

export const apiError = (status: number, code: string, headers: Record<string, string> = {}) =>
	json(status, { code, message: 'test' }, headers);

export interface Call {
	path: string;
	query: Record<string, string>;
	authorization: string | null;
	signal: AbortSignal | undefined;
}

/**
 * A fake `fetch` answering by path from a handler; records every call. The handler gets the
 * path without the base URL and the parsed query.
 */
export function fakeFetch(handler: (call: Call) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		const call: Call = {
			path: url.pathname,
			query: Object.fromEntries(url.searchParams),
			authorization: headers.get('authorization'),
			signal: init?.signal ?? undefined
		};
		calls.push(call);
		return handler(call);
	});
	return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

/** A client over a real lane with no spacing, answering from `handler`. */
export function fakeClient(
	handler: (call: Call) => Response | Promise<Response>,
	options: Partial<LaneOptions> = {}
): { client: ArenaClient; calls: Call[] } {
	const { fetch, calls } = fakeFetch(handler);
	const lane = new ArenaLane({ config: CONFIG, fetch, minIntervalMs: 0, ...options });
	return { client: createArenaClient(lane), calls };
}
