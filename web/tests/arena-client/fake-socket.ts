import type { WebSocketLike } from '../../src/lib/arena-client/socket.ts';

/** A scripted WebSocket: the test opens it, feeds server frames and closes it. */
export class FakeWebSocket implements WebSocketLike {
	readyState = 0;
	readonly sent: unknown[] = [];
	closedWith: number | null = null;
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;

	constructor(readonly url: string) {}

	send(data: string): void {
		this.sent.push(JSON.parse(data));
	}

	close(code?: number): void {
		this.closedWith = code ?? 1005;
		this.readyState = 3;
	}

	open(): void {
		this.readyState = 1;
		this.onopen?.({});
	}

	receive(t: string, d?: unknown): void {
		this.onmessage?.({ data: JSON.stringify(d === undefined ? { t } : { t, d }) });
	}

	raw(text: string): void {
		this.onmessage?.({ data: text });
	}

	serverClose(code: number, reason = ''): void {
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}

	/** Frames sent with type `t`. */
	frames(t: string): { t: string; d?: Record<string, unknown> }[] {
		return (this.sent as { t: string; d?: Record<string, unknown> }[]).filter((f) => f.t === t);
	}
}

/** A factory that records every socket it opens. */
export function socketFactory(): {
	sockets: FakeWebSocket[];
	create: (url: string) => FakeWebSocket;
} {
	const sockets: FakeWebSocket[] = [];
	return {
		sockets,
		create: (url) => {
			const ws = new FakeWebSocket(url);
			sockets.push(ws);
			return ws;
		}
	};
}

export const HELLO = {
	v: 1,
	u: '7',
	name: 'alice',
	resume: 'r1.abc',
	exp: 1_000_000 + 15 * 60_000,
	ts: 1_000_000,
	hb: 10_000,
	idle: 30_000
};
