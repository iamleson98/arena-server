import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	formatClock,
	msUntilNextDigit,
	remainingMs,
	ServerClock
} from '../../src/lib/arena-client/clock.ts';
import {
	GameStore,
	initialGameState,
	reduceGame,
	type GameState
} from '../../src/lib/arena-client/game.ts';
import type { ServerFrame } from '../../src/lib/arena-client/protocol.ts';
import { parseServerFrame } from '../../src/lib/arena-client/protocol.ts';
import { ArenaSocket } from '../../src/lib/arena-client/socket.ts';
import { HELLO, socketFactory } from './fake-socket.ts';

const G = 'aB3dE5gH';
const ctx = { mono: 0, selfName: 'alice' };

/** Builds a frame through the real parser, so the fixtures match the wire schema. */
function frame(t: string, d: Record<string, unknown>): ServerFrame {
	const parsed = parseServerFrame(JSON.stringify({ t, d }));
	if (parsed.kind !== 'frame') throw new Error(`bad fixture ${t}`);
	return parsed.frame;
}

const full = (over: Record<string, unknown> = {}) =>
	frame('full', {
		g: G,
		v: 2,
		rated: true,
		w: { u: 'alice', r: 1500, on: true },
		b: { u: 'bob', r: 1490, on: true },
		moves: 'e2e4 e7e5',
		c: { w: 30_000, b: 29_800, init: 30_000, inc: 300, run: 'w', ts: 1_000_000 },
		st: 'started',
		res: '*',
		off: null,
		spec: 3,
		...over
	});

function run(state: GameState, ...frames: ServerFrame[]) {
	const effects = [];
	for (const f of frames) {
		const out = reduceGame(state, f, ctx);
		state = out.state;
		effects.push(...out.effects);
	}
	return { state, effects };
}

describe('reduceGame', () => {
	it('adopts a full: moves, SAN, position, clock, colour by name', () => {
		const { state } = run(initialGameState(G), full());
		expect(state.phase).toBe('live');
		expect(state.v).toBe(2);
		expect(state.sans).toEqual(['e4', 'e5']);
		expect(state.fens).toHaveLength(3);
		expect(state.me).toBe('w');
		expect(state.clock).toEqual({ w: 30_000, b: 29_800, run: 'w', ts: 1_000_000 });
	});

	it('applies moves in v order, ignores duplicates and resyncs once on a gap', () => {
		const move3 = frame('move', {
			g: G,
			v: 3,
			u: 'g1f3',
			s: 'Nf3',
			c: { w: 29_900, b: 29_800 },
			ts: 1_001_000
		});
		let { state, effects } = run(initialGameState(G), full(), move3, move3);
		expect(state.moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
		expect(state.clock).toEqual({ w: 29_900, b: 29_800, run: 'b', ts: 1_001_000 });
		expect(effects.map((e) => e.type)).toEqual(['moved']);

		const move5 = frame('move', { g: G, v: 5, u: 'f1c4', s: 'Bc4', c: { w: 1, b: 1 }, ts: 2 });
		({ state, effects } = run(state, move5, move5));
		expect(state.moves).toHaveLength(3);
		expect(state.resyncing).toBe(true);
		expect(effects).toEqual([{ type: 'resync', v: 3 }]);

		// the answer to resync is a full whose v is adopted
		({ state } = run(state, full({ v: 5, moves: 'e2e4 e7e5 g1f3 b8c6' })));
		expect(state.resyncing).toBe(false);
		expect(state.v).toBe(5);
		expect(state.sans.at(-1)).toBe('Nc6');
	});

	it('resyncs when a move does not replay on its position', () => {
		const bad = frame('move', { g: G, v: 3, u: 'e1e3', s: 'Ke3', c: { w: 1, b: 1 }, ts: 2 });
		const { state, effects } = run(initialGameState(G), full(), bad);
		expect(state.moves).toHaveLength(2);
		expect(effects).toEqual([{ type: 'resync', v: 2 }]);
	});

	it('treats the archived end as final and ignores its v entirely', () => {
		const live = run(initialGameState(G), full({ v: 9 })).state;
		const arch = frame('end', {
			g: G,
			v: 3,
			st: 'resign',
			res: '0-1',
			c: { w: 25_000, b: 26_000 },
			arch: true
		});
		const { state, effects } = run(live, arch);
		expect(state.phase).toBe('ended');
		expect(state.v).toBe(9);
		expect(state.result).toEqual({ st: 'resign', res: '0-1', archived: true });
		expect(state.clock).toEqual({ w: 25_000, b: 26_000, run: null, ts: null });
		expect(effects).toEqual([{ type: 'ended', result: state.result }]);
	});

	it('accepts an archived end before any full (a game that left memory)', () => {
		const arch = frame('end', {
			g: G,
			v: 41,
			st: 'mate',
			res: '1-0',
			c: { w: 1, b: 2 },
			arch: true
		});
		const { state, effects } = run(initialGameState(G), arch);
		expect(state.phase).toBe('ended');
		expect(state.v).toBeNull();
		expect(effects).toEqual([]);
	});

	it('ends in order on a live end and drops the pending move', () => {
		const live = { ...run(initialGameState(G), full()).state, pending: 'g1f3' };
		const end = frame('end', {
			g: G,
			v: 3,
			st: 'outoftime',
			res: '0-1',
			c: { w: 0, b: 29_000 }
		});
		const { state, effects } = run(live, end);
		expect(state.phase).toBe('ended');
		expect(state.pending).toBeNull();
		expect(effects).toHaveLength(1);
	});

	it('tracks draw offers as events, presence and the abandon claim as non-events', () => {
		const offer = frame('offer', { g: G, v: 3, k: 'draw', by: 'b', on: true });
		const presence = frame('presence', { g: G, w: true, b: false, claim: 12 });
		const { state } = run(initialGameState(G), full(), offer, presence);
		expect(state.v).toBe(3);
		expect(state.offers).toEqual({ w: false, b: true });
		expect(state.players?.b.on).toBe(false);
		expect(state.claim).toEqual({ secs: 12, at: 0 });
	});

	it('retries a gone game once, then gives up', () => {
		const gone = frame('err', { g: G, c: 'gone', m: '' });
		let { state, effects } = run(initialGameState(G), full(), gone);
		expect(state.phase).toBe('live');
		expect(effects).toEqual([{ type: 'resubscribe', delayMs: 3000 }]);
		({ state, effects } = run(state, gone));
		expect(state.phase).toBe('gone');
		expect(effects).toEqual([]);
	});

	it('gives up at once on a gone game it never saw, and on a private one', () => {
		const gone = frame('err', { g: G, c: 'gone', m: '' });
		expect(run(initialGameState(G), gone).state.phase).toBe('gone');
		const priv = frame('err', { g: G, c: 'private', m: '' });
		expect(run(initialGameState(G), priv).state.phase).toBe('private');
	});

	it('resubscribes later when the sub was refused for capacity', () => {
		const capacity = frame('err', { g: G, c: 'capacity', m: '' });
		const { effects } = run(initialGameState(G), capacity);
		expect(effects).toEqual([{ type: 'resubscribe-later' }]);
	});

	it('keeps the rating frame of its game and ignores other games', () => {
		const rating = frame('rating', {
			g: G,
			perf: 'blitz',
			st: 'applied',
			w: { u: '7', before: 1500, after: 1508, rd: 61, delta: 8 },
			b: { u: '9', before: 1490, after: 1482, rd: 61, delta: -8 }
		});
		const other = frame('rating', { g: 'zzzzzzzz', perf: 'blitz', st: 'failed' });
		const { state } = run(initialGameState(G), full(), other, rating);
		expect(state.rating?.w?.delta).toBe(8);
	});
});

describe('clock math', () => {
	it('counts the running side down from ts on the monotonic clock', () => {
		let mono = 100;
		const clock = new ServerClock(() => mono);
		const snapshot = { w: 30_000, b: 29_800, run: 'w' as const, ts: 1_000_000 };
		expect(remainingMs(snapshot, 'w', clock.now())).toBe(300_000);
		clock.sync(1_000_250);
		mono += 1000;
		expect(remainingMs(snapshot, 'w', clock.now())).toBe(298_750);
		expect(remainingMs(snapshot, 'b', clock.now())).toBe(298_000);
		mono += 10_000_000;
		expect(remainingMs(snapshot, 'w', clock.now())).toBe(0);
	});

	it('formats minutes, hours and tenths', () => {
		expect(formatClock(299_000)).toBe('4:59');
		expect(formatClock(3_909_000)).toBe('1:05:09');
		expect(formatClock(9_450)).toBe('0:09.4');
		expect(formatClock(-5)).toBe('0:00.0');
	});

	it('sleeps until the displayed digits change: next second above 10 s, next tenth below', () => {
		for (const ms of [299_000, 298_999, 12_345, 10_500, 10_000, 9_999, 9_450, 101]) {
			const wait = msUntilNextDigit(ms);
			expect(formatClock(ms - wait)).not.toBe(formatClock(ms));
			expect(formatClock(ms - wait + 1)).toBe(formatClock(ms));
		}
		expect(msUntilNextDigit(299_000)).toBe(1);
		expect(msUntilNextDigit(299_999)).toBe(1000);
		expect(msUntilNextDigit(9_450)).toBe(51);
		expect(msUntilNextDigit(0)).toBe(1000);
	});
});

describe('GameStore', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	async function connected() {
		const factory = socketFactory();
		const socket = new ArenaSocket({
			url: 'wss://arena.test/ws',
			mode: 'player',
			getTicket: async () => 'v4.public.t',
			createSocket: factory.create,
			clock: new ServerClock(() => Date.now())
		});
		const store = new GameStore(socket, G);
		store.start();
		await vi.advanceTimersByTimeAsync(0);
		const ws = factory.sockets[0]!;
		ws.open();
		ws.receive('hello', HELLO);
		return { store, ws };
	}

	it('subscribes, sends moves with v and the lag claim, and clears the pending move on its ack', async () => {
		const { store, ws } = await connected();
		expect(ws.frames('sub')).toHaveLength(1);
		ws.receive('full', JSON.parse(JSON.stringify(full({ moves: 'e2e4 e7e5' }).d)));
		expect(store.canMove()).toBe(true);
		expect(store.move('g1f3')).toBe(true);
		expect(ws.frames('move')).toEqual([{ t: 'move', d: { g: G, u: 'g1f3', v: 2 } }]);
		expect(store.state.pending).toBe('g1f3');
		expect(store.move('b1c3')).toBe(false);
		ws.receive('move', { g: G, v: 3, u: 'g1f3', s: 'Nf3', c: { w: 1, b: 1 }, ts: 1 });
		expect(store.state.pending).toBeNull();
		expect(store.canMove()).toBe(false);
	});

	it('sends resync on a gap and unsubscribes on destroy', async () => {
		const { store, ws } = await connected();
		ws.receive('full', JSON.parse(JSON.stringify(full().d)));
		ws.receive('offer', { g: G, v: 4, k: 'draw', by: 'b', on: true });
		expect(ws.frames('resync')).toEqual([{ t: 'resync', d: { g: G, v: 2 } }]);
		store.destroy();
		expect(ws.frames('unsub')).toHaveLength(1);
	});

	it('retries the sub of a gone game after 3 s', async () => {
		const { ws } = await connected();
		ws.receive('full', JSON.parse(JSON.stringify(full().d)));
		ws.receive('err', { g: G, c: 'gone', m: '' });
		await vi.advanceTimersByTimeAsync(2999);
		expect(ws.frames('sub')).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(ws.frames('sub')).toHaveLength(2);
	});
});
