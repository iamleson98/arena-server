import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerClock } from '../../src/lib/arena-client/clock.ts';
import { ArenaSocket, type SocketStatus } from '../../src/lib/arena-client/socket.ts';
import { TicketError } from '../../src/lib/arena-client/ticket.ts';
import { HELLO, socketFactory } from './fake-socket.ts';

const GAME = 'aB3dE5gH';

function player(random = () => 0.5) {
	const factory = socketFactory();
	let n = 0;
	const getTicket = vi.fn(async () => `v4.public.ticket${++n}`);
	const statuses: SocketStatus['kind'][] = [];
	const socket = new ArenaSocket({
		url: 'wss://arena.test/ws',
		mode: 'player',
		getTicket,
		createSocket: factory.create,
		random,
		clock: new ServerClock(() => Date.now())
	});
	socket.on((event) => {
		if (event.type === 'status') statuses.push(event.status.kind);
	});
	return { socket, getTicket, statuses, sockets: factory.sockets };
}

/** Lets the ticket promise resolve and the scheduled timers run. */
const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
});
afterEach(() => {
	vi.useRealTimers();
});

describe('player socket', () => {
	it('authenticates with a fresh ticket in the first frame, then subscribes its games', async () => {
		const { socket, getTicket, sockets } = player();
		socket.watch(GAME);
		socket.start();
		await flush();
		expect(getTicket).toHaveBeenCalledTimes(1);
		expect(sockets).toHaveLength(1);
		const ws = sockets[0]!;
		expect(ws.url).toBe('wss://arena.test/ws');
		ws.open();
		expect(ws.sent[0]).toEqual({ t: 'auth', d: { ticket: 'v4.public.ticket1' } });
		ws.receive('hello', { ...HELLO, g: GAME });
		expect(socket.status.kind).toBe('open');
		expect(socket.hello?.g).toBe(GAME);
		expect(ws.frames('sub')).toEqual([{ t: 'sub', d: { k: 'game', id: GAME } }]);
	});

	it('sends a heartbeat every hb, syncs the server time from n and measures the round trip', async () => {
		const { socket, sockets } = player();
		socket.start();
		await flush();
		const ws = sockets[0]!;
		ws.open();
		ws.receive('hello', HELLO);
		await flush(10_000);
		expect(ws.frames('p')).toHaveLength(1);
		await flush(40);
		ws.receive('n', { ts: 1_010_100 });
		expect(socket.rttMs).toBe(40);
		expect(socket.lagClaimCs()).toBe(2);
		expect(socket.clock.now()).toBe(1_010_100);
		await flush(500);
		expect(socket.clock.now()).toBe(1_010_600);
	});

	it('reconnects after a dropped connection with jitter and the resume token', async () => {
		const { socket, getTicket, sockets, statuses } = player(() => 0.5);
		socket.watch(GAME);
		socket.start();
		await flush();
		sockets[0]!.open();
		sockets[0]!.receive('hello', HELLO);
		sockets[0]!.serverClose(1006);
		expect(socket.status).toEqual({ kind: 'waiting', delayMs: 500 });
		await flush(499);
		expect(sockets).toHaveLength(1);
		await flush(1);
		expect(sockets).toHaveLength(2);
		sockets[1]!.open();
		expect(sockets[1]!.sent[0]).toEqual({ t: 'auth', d: { resume: 'r1.abc' } });
		expect(getTicket).toHaveBeenCalledTimes(1);
		sockets[1]!.receive('hello', { ...HELLO, resume: 'r1.def' });
		expect(sockets[1]!.frames('sub')).toHaveLength(1);
		expect(statuses).toEqual(['connecting', 'open', 'waiting', 'connecting', 'open']);
	});

	it('backs off exponentially with full jitter up to 30 s', async () => {
		const { socket, sockets } = player(() => 0.999);
		socket.start();
		await flush();
		const delays: number[] = [];
		for (let i = 0; i < 7; i++) {
			sockets.at(-1)!.serverClose(1006);
			const status = socket.status;
			if (status.kind !== 'waiting') throw new Error('not waiting');
			delays.push(status.delayMs);
			await flush(status.delayMs);
		}
		expect(delays).toEqual([999, 1998, 3996, 7992, 15984, 29970, 29970]);
	});

	it('falls back to a fresh ticket at once when the resume token is refused (4401)', async () => {
		const { socket, getTicket, sockets } = player();
		socket.start();
		await flush();
		sockets[0]!.open();
		sockets[0]!.receive('hello', HELLO);
		sockets[0]!.serverClose(1006);
		await flush(500);
		sockets[1]!.open();
		expect(sockets[1]!.sent[0]).toEqual({ t: 'auth', d: { resume: 'r1.abc' } });
		sockets[1]!.serverClose(4401, 'unauthorized');
		expect(socket.status).toEqual({ kind: 'waiting', delayMs: 0 });
		await flush();
		expect(getTicket).toHaveBeenCalledTimes(2);
		sockets[2]!.open();
		expect(sockets[2]!.sent[0]).toEqual({ t: 'auth', d: { ticket: 'v4.public.ticket2' } });
	});

	it('fetches a new ticket and backs off after a refused ticket (4401)', async () => {
		const { socket, getTicket, sockets } = player();
		socket.start();
		await flush();
		sockets[0]!.open();
		sockets[0]!.serverClose(4401, 'unauthorized');
		expect(socket.status.kind).toBe('waiting');
		await flush(1000);
		expect(getTicket).toHaveBeenCalledTimes(2);
		sockets[1]!.open();
		expect(sockets[1]!.sent[0]).toEqual({ t: 'auth', d: { ticket: 'v4.public.ticket2' } });
	});

	it('never reconnects by itself after 4409 (displaced); restart() is the user action', async () => {
		const { socket, sockets } = player();
		socket.start();
		await flush();
		sockets[0]!.open();
		sockets[0]!.receive('hello', HELLO);
		sockets[0]!.serverClose(4409);
		expect(socket.status.kind).toBe('displaced');
		await flush(120_000);
		expect(sockets).toHaveLength(1);
		socket.restart();
		await flush();
		expect(sockets).toHaveLength(2);
	});

	it('never reconnects after 4403 (denied), not even on a nudge', async () => {
		const { socket, sockets } = player();
		socket.start();
		await flush();
		sockets[0]!.open();
		sockets[0]!.serverClose(4403);
		expect(socket.status.kind).toBe('denied');
		socket.nudge();
		await flush(120_000);
		expect(sockets).toHaveLength(1);
	});

	it('waits the retry-after of a 4503 plus jitter', async () => {
		const { socket, sockets } = player(() => 0.25);
		socket.start();
		await flush();
		sockets[0]!.open();
		sockets[0]!.serverClose(4503, 'retry-after=7');
		expect(socket.status).toEqual({ kind: 'waiting', delayMs: 7250 });
		await flush(7249);
		expect(sockets).toHaveLength(1);
		await flush(1);
		expect(sockets).toHaveLength(2);
	});

	it('acts on the first reconnect frame of a drain only', async () => {
		const { socket, sockets } = player();
		socket.start();
		await flush();
		const ws = sockets[0]!;
		ws.open();
		ws.receive('hello', HELLO);
		ws.receive('reconnect', { after_ms: 2000 });
		expect(ws.closedWith).toBe(1000);
		expect(socket.status).toEqual({ kind: 'waiting', delayMs: 2000 });
		ws.receive('reconnect', { after_ms: 15_000 });
		ws.serverClose(1012);
		expect(socket.status).toEqual({ kind: 'waiting', delayMs: 2000 });
		socket.nudge();
		expect(sockets).toHaveLength(1);
		await flush(2000);
		expect(sockets).toHaveLength(2);
	});

	it('replaces a connection that went silent past idle', async () => {
		const { socket, sockets } = player();
		socket.start();
		await flush();
		sockets[0]!.open();
		sockets[0]!.receive('hello', HELLO);
		// nobody answers the heartbeats: 10 s (idle 30 s + one beat) later the socket is dropped
		await flush(40_000);
		expect(socket.status.kind).toBe('open');
		await flush(10_000);
		expect(sockets[0]!.closedWith).toBe(1000);
		expect(socket.status.kind).toBe('waiting');
	});

	it('stops at signed-out without opening a socket', async () => {
		const factory = socketFactory();
		const socket = new ArenaSocket({
			url: 'wss://arena.test/ws',
			mode: 'player',
			getTicket: async () => {
				throw new TicketError('signed-out');
			},
			createSocket: factory.create
		});
		socket.start();
		await flush(60_000);
		expect(socket.status.kind).toBe('signed-out');
		expect(factory.sockets).toHaveLength(0);
	});

	it('stops at a refused ticket and keeps the reason', async () => {
		const factory = socketFactory();
		const socket = new ArenaSocket({
			url: 'wss://arena.test/ws',
			mode: 'player',
			getTicket: async () => {
				throw new TicketError('refused', 'email_unverified');
			},
			createSocket: factory.create
		});
		socket.start();
		await flush(60_000);
		expect(socket.status).toEqual({ kind: 'refused', refusal: 'email_unverified' });
		expect(factory.sockets).toHaveLength(0);
	});

	it('retries an unavailable ticket endpoint with backoff', async () => {
		const factory = socketFactory();
		const getTicket = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(new TicketError('unavailable'))
			.mockResolvedValue('v4.public.ok');
		const socket = new ArenaSocket({
			url: 'wss://arena.test/ws',
			mode: 'player',
			getTicket,
			createSocket: factory.create,
			random: () => 0.5
		});
		socket.start();
		await flush();
		expect(socket.status).toEqual({ kind: 'waiting', delayMs: 500 });
		await flush(500);
		expect(factory.sockets).toHaveLength(1);
	});

	it('counts and drops malformed frames, ignores unknown types', async () => {
		const { socket, sockets } = player();
		const frames: string[] = [];
		socket.on((e) => {
			if (e.type === 'frame') frames.push(e.frame.t);
		});
		socket.start();
		await flush();
		const ws = sockets[0]!;
		ws.open();
		ws.receive('hello', HELLO);
		ws.raw('not json');
		ws.receive('move', { g: GAME, v: 'x' });
		ws.receive('chat', { text: 'hi' });
		ws.receive('seek-end', { why: 'expired', extra: 1 });
		expect(socket.invalidFrames).toBe(2);
		expect(frames).toEqual(['seek-end']);
	});

	it('resubscribes at once after err away', async () => {
		const { socket, sockets } = player();
		socket.watch(GAME);
		socket.start();
		await flush();
		const ws = sockets[0]!;
		ws.open();
		ws.receive('hello', HELLO);
		ws.receive('err', { g: GAME, c: 'away', m: '' });
		expect(ws.frames('sub')).toHaveLength(2);
	});
});

describe('guest socket', () => {
	it('sends no auth frame and subscribes after hello', async () => {
		const factory = socketFactory();
		const socket = new ArenaSocket({
			url: 'wss://arena.test/watch',
			mode: 'guest',
			createSocket: factory.create,
			random: () => 0.5
		});
		socket.watch(GAME);
		socket.start();
		await flush();
		const ws = factory.sockets[0]!;
		ws.open();
		expect(ws.sent).toEqual([]);
		ws.receive('hello', { v: 1, guest: true, ts: 5, hb: 10_000, idle: 30_000 });
		expect(ws.sent).toEqual([{ t: 'sub', d: { k: 'game', id: GAME } }]);
		socket.unwatch(GAME);
		expect(ws.frames('unsub')).toHaveLength(1);
	});

	it('refuses to build a player socket without a ticket source', () => {
		expect(() => new ArenaSocket({ url: 'wss://x/ws', mode: 'player' })).toThrow();
	});
});
