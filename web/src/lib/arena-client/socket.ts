// The socket state machine of PROTOCOL §5: a player socket (`/ws`, auth frame with a ticket or a
// resume token) or a guest socket (`/watch`, no auth). Heartbeat every `hb`, server time from
// `hello.ts` and `n.ts`, reconnect with full-jitter backoff, the first `reconnect` frame of a
// drain, `retry-after` on 4503, a fresh ticket after 4401 and NO automatic reconnect after 4403
// (denied) or 4409 (another socket of the user took over: two tabs would evict each other forever).
import { backoffDelay, retryAfterDelay } from './backoff.ts';
import { ServerClock } from './clock.ts';
import {
	CLOSE,
	parseServerFrame,
	retryAfterMs,
	type ClientFrame,
	type Hello,
	type ServerFrame
} from './protocol.ts';
import { TicketError, type TicketRefusal, type TicketSource } from './ticket.ts';

/** The part of the DOM `WebSocket` the client uses; tests pass a fake. */
export type WebSocketLike = {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number; reason: string }) => void) | null;
	onerror: ((event: unknown) => void) | null;
};

export type WebSocketFactory = (url: string) => WebSocketLike;

const OPEN = 1;

export type SocketStatus =
	| { kind: 'idle' }
	/** Fetching a ticket, opening the socket or waiting for `hello`. */
	| { kind: 'connecting' }
	| { kind: 'open' }
	/** Reconnecting after `delayMs` (backoff, a drain or a busy server). */
	| { kind: 'waiting'; delayMs: number }
	/** The portal has no signed-in user: no player socket until `restart()`. */
	| { kind: 'signed-out' }
	/** The portal refused a ticket (403), for `refusal` when it said why. */
	| { kind: 'refused'; refusal: TicketRefusal | null }
	/** 4409: another socket of the user took over; only `restart()` (a user action) reconnects. */
	| { kind: 'displaced' }
	/** 4403: the user is on the server's deny list; never reconnects. */
	| { kind: 'denied' }
	| { kind: 'stopped' };

export type SocketEvent =
	| { type: 'status'; status: SocketStatus }
	| { type: 'hello'; hello: Hello }
	| { type: 'frame'; frame: ServerFrame };

export type SocketListener = (event: SocketEvent) => void;

export type ArenaSocketOptions = {
	/** `wss://host/ws` (player) or `wss://host/watch` (guest). */
	url: string;
	mode: 'player' | 'guest';
	/** Player sockets: where a fresh ticket comes from. */
	getTicket?: TicketSource;
	createSocket?: WebSocketFactory;
	random?: () => number;
	clock?: ServerClock;
};

/** A resume token is not offered in its last 30 s: the server could refuse it on arrival. */
const RESUME_MARGIN_MS = 30_000;
/** Delay range of a resubscription after `err capacity` or `err busy` on a `sub`. */
const RESUB_MIN_MS = 5000;
/** Smoothing of the measured round trip (exponentially weighted). */
const RTT_WEIGHT = 0.25;

export class ArenaSocket {
	readonly mode: 'player' | 'guest';
	readonly clock: ServerClock;
	/** Frames that were not JSON or had missing or mistyped fields (dropped). */
	invalidFrames = 0;
	/** Smoothed round trip of heartbeat `p` to `n`, in ms; null before the first answer. */
	rttMs: number | null = null;

	#status: SocketStatus = { kind: 'idle' };
	#hello: Hello | null = null;
	readonly #url: string;
	readonly #getTicket: TicketSource | undefined;
	readonly #create: WebSocketFactory;
	readonly #random: () => number;
	readonly #listeners = new Set<SocketListener>();
	/** Games this socket keeps subscribed (sent again after every `hello`). */
	readonly #games = new Set<string>();
	readonly #resubTimers = new Map<string, ReturnType<typeof setTimeout>>();

	#ws: WebSocketLike | null = null;
	/** Bumped on every connect and stop: a stale async ticket fetch or socket event is ignored. */
	#generation = 0;
	#attempt = 0;
	#resume: { token: string; exp: number } | null = null;
	#usedResume = false;
	#planned: number | null = null;
	#retry: ReturnType<typeof setTimeout> | null = null;
	#heartbeat: ReturnType<typeof setInterval> | null = null;
	#lastRx = 0;
	#pingSentAt: number | null = null;

	constructor(options: ArenaSocketOptions) {
		if (options.mode === 'player' && !options.getTicket) {
			throw new Error('a player socket needs getTicket');
		}
		this.mode = options.mode;
		this.#url = options.url;
		this.#getTicket = options.getTicket;
		this.#create = options.createSocket ?? ((url) => new WebSocket(url) as WebSocketLike);
		this.#random = options.random ?? Math.random;
		this.clock = options.clock ?? new ServerClock();
	}

	get status(): SocketStatus {
		return this.#status;
	}

	/** The last `hello` of the current connection (user, name, live game). */
	get hello(): Hello | null {
		return this.#hello;
	}

	/** Listens to status changes, `hello` and every parsed frame; returns the unsubscribe. */
	on(listener: SocketListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Connects if idle; a no-op while connecting or open. */
	start(): void {
		if (this.#status.kind === 'idle') void this.#connect();
	}

	/**
	 * A user action after `displaced`, `signed-out`, `refused` or `stopped`, or "retry now"
	 * while waiting: connects at once with a fresh attempt count. Never called by the client
	 * itself after 4409 or 4403.
	 */
	restart(): void {
		this.#teardown();
		this.#attempt = 0;
		void this.#connect();
	}

	/** The tab became visible or the network came back: skip the remaining backoff. */
	nudge(): void {
		if (this.#status.kind === 'waiting' && this.#planned === null) {
			this.#teardown();
			void this.#connect();
		}
	}

	stop(): void {
		this.#teardown();
		for (const timer of this.#resubTimers.values()) clearTimeout(timer);
		this.#resubTimers.clear();
		this.#setStatus({ kind: 'stopped' });
	}

	/** Sends a frame if the socket is authenticated; false otherwise (the caller decides). */
	send(frame: ClientFrame): boolean {
		const ws = this.#ws;
		if (!ws || ws.readyState !== OPEN || this.#status.kind !== 'open') return false;
		ws.send(JSON.stringify(frame));
		return true;
	}

	/** Keeps game `id` subscribed on this socket, across reconnects. */
	watch(id: string): void {
		this.#games.add(id);
		this.#sendSub(id);
	}

	/** Stops watching game `id`. */
	unwatch(id: string): void {
		this.#clearResub(id);
		if (this.#games.delete(id)) this.send({ t: 'unsub', d: { k: 'game', id } });
	}

	/** Subscribes `id` again now (`err away`, a `gone` retry). */
	resubscribe(id: string): void {
		this.#clearResub(id);
		this.#sendSub(id);
	}

	/** Subscribes `id` again after 5-10 s (`err capacity`, `err busy` on a `sub`). */
	resubscribeLater(id: string, minMs = RESUB_MIN_MS): void {
		this.#clearResub(id);
		const delay = minMs + Math.floor(this.#random() * minMs);
		this.#resubTimers.set(
			id,
			setTimeout(() => {
				this.#resubTimers.delete(id);
				this.#sendSub(id);
			}, delay)
		);
	}

	/** The lag claim of a move in centiseconds: half the measured round trip. */
	lagClaimCs(): number | undefined {
		return this.rttMs === null ? undefined : Math.max(0, Math.round(this.rttMs / 20));
	}

	#sendSub(id: string): void {
		if (this.#games.has(id)) this.send({ t: 'sub', d: { k: 'game', id } });
	}

	#clearResub(id: string): void {
		const timer = this.#resubTimers.get(id);
		if (timer !== undefined) clearTimeout(timer);
		this.#resubTimers.delete(id);
	}

	#emit(event: SocketEvent): void {
		for (const listener of [...this.#listeners]) listener(event);
	}

	#setStatus(status: SocketStatus): void {
		this.#status = status;
		this.#emit({ type: 'status', status });
	}

	/** Detaches and closes the current socket and clears every timer of the connection. */
	#teardown(): void {
		this.#generation += 1;
		this.#clearConnectionTimers();
		if (this.#retry !== null) clearTimeout(this.#retry);
		this.#retry = null;
		this.#planned = null;
		const ws = this.#ws;
		this.#ws = null;
		this.#hello = null;
		if (ws) {
			ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
			if (ws.readyState <= OPEN) ws.close(1000);
		}
	}

	#clearConnectionTimers(): void {
		if (this.#heartbeat !== null) clearInterval(this.#heartbeat);
		this.#heartbeat = null;
		this.#pingSentAt = null;
	}

	#usableResume(): string | null {
		const resume = this.#resume;
		const now = this.clock.now();
		if (!resume || now === null || resume.exp - RESUME_MARGIN_MS <= now) return null;
		return resume.token;
	}

	async #connect(): Promise<void> {
		const generation = ++this.#generation;
		this.#planned = null;
		this.#setStatus({ kind: 'connecting' });
		let auth: ClientFrame | null = null;
		if (this.mode === 'player') {
			const resume = this.#usableResume();
			if (resume !== null) {
				auth = { t: 'auth', d: { resume } };
				this.#usedResume = true;
			} else {
				const getTicket = this.#getTicket;
				let ticket: string;
				try {
					if (!getTicket) throw new TicketError('signed-out');
					// Fetched before the upgrade: the server allows 3 s for the auth frame.
					ticket = await getTicket();
				} catch (error) {
					if (generation !== this.#generation) return;
					const failed =
						error instanceof TicketError ? error : new TicketError('unavailable');
					if (failed.failure === 'signed-out') this.#setStatus({ kind: 'signed-out' });
					else if (failed.failure === 'refused')
						this.#setStatus({ kind: 'refused', refusal: failed.refusal });
					else this.#schedule(this.#nextBackoff());
					return;
				}
				if (generation !== this.#generation) return;
				auth = { t: 'auth', d: { ticket } };
				this.#usedResume = false;
			}
		}
		let ws: WebSocketLike;
		try {
			ws = this.#create(this.#url);
		} catch {
			this.#schedule(this.#nextBackoff());
			return;
		}
		this.#ws = ws;
		ws.onopen = () => {
			if (auth !== null) ws.send(JSON.stringify(auth));
		};
		ws.onmessage = (event) => {
			if (this.#ws === ws && typeof event.data === 'string') this.#onMessage(event.data);
		};
		ws.onclose = (event) => {
			if (this.#ws === ws) this.#onClose(event.code, event.reason);
		};
		ws.onerror = () => {
			// a close event follows every error
		};
	}

	#onMessage(text: string): void {
		this.#lastRx = this.clock.mono();
		const parsed = parseServerFrame(text);
		if (parsed.kind === 'invalid') {
			this.invalidFrames += 1;
			return;
		}
		if (parsed.kind === 'unknown') return;
		const frame = parsed.frame;
		switch (frame.t) {
			case 'hello':
				this.#onHello(frame.d);
				return;
			case 'n':
				this.clock.sync(frame.d.ts);
				if (this.#pingSentAt !== null) {
					const sample = this.clock.mono() - this.#pingSentAt;
					this.rttMs =
						this.rttMs === null
							? sample
							: this.rttMs + RTT_WEIGHT * (sample - this.rttMs);
					this.#pingSentAt = null;
				}
				if (frame.d.resume && frame.d.exp !== undefined) {
					this.#resume = { token: frame.d.resume, exp: frame.d.exp };
				}
				return;
			case 'reconnect':
				// Only the first `reconnect` of a drain counts; the close that follows is planned.
				if (this.#planned === null) this.#leave(frame.d.after_ms);
				return;
			case 'err':
				// the socket was marked away: subscribe again (a `full` answers)
				if (frame.d.c === 'away' && frame.d.g) this.resubscribe(frame.d.g);
				break;
			default:
				break;
		}
		this.#emit({ type: 'frame', frame });
	}

	#onHello(hello: Hello): void {
		this.#hello = hello;
		this.#attempt = 0;
		this.clock.sync(hello.ts);
		if (hello.resume && hello.exp !== undefined) {
			this.#resume = { token: hello.resume, exp: hello.exp };
		}
		this.#lastRx = this.clock.mono();
		this.#clearConnectionTimers();
		if (Number.isFinite(hello.hb) && hello.hb > 0) {
			const silence = Math.max(hello.idle, hello.hb) + hello.hb;
			this.#heartbeat = setInterval(() => this.#beat(silence), hello.hb);
		}
		this.#setStatus({ kind: 'open' });
		this.#emit({ type: 'hello', hello });
		for (const id of this.#games) this.#sendSub(id);
	}

	/** Heartbeat; a connection that has been silent too long is presumed dead and replaced. */
	#beat(silenceMs: number): void {
		if (this.clock.mono() - this.#lastRx > silenceMs) {
			this.#leave(null);
			return;
		}
		if (this.send({ t: 'p' })) this.#pingSentAt = this.clock.mono();
	}

	/** Drops the current socket ourselves and reconnects after `plannedMs` (or a backoff). */
	#leave(plannedMs: number | null): void {
		this.#teardown();
		this.#schedule(plannedMs ?? this.#nextBackoff(), plannedMs !== null);
	}

	#onClose(code: number, reason: string): void {
		this.#clearConnectionTimers();
		this.#ws = null;
		this.#hello = null;
		if (code === CLOSE.denied) {
			this.#generation += 1;
			this.#setStatus({ kind: 'denied' });
			return;
		}
		if (code === CLOSE.displaced) {
			this.#generation += 1;
			this.#setStatus({ kind: 'displaced' });
			return;
		}
		if (code === CLOSE.unauthorized && this.#usedResume) {
			// The resume token was refused (expired chain, rotated key): fall back to a ticket now.
			this.#resume = null;
			this.#schedule(0);
			return;
		}
		if (code === CLOSE.busy) {
			const after = retryAfterMs(reason);
			this.#schedule(
				after === null ? this.#nextBackoff() : retryAfterDelay(after, this.#random)
			);
			return;
		}
		// 4401 after a ticket (the next connect fetches a fresh one), 1012, 4400, 4408, 4429, a
		// dropped connection or a failed connect: back off with jitter.
		this.#schedule(this.#nextBackoff());
	}

	#nextBackoff(): number {
		const delay = backoffDelay(this.#attempt, this.#random);
		this.#attempt += 1;
		return delay;
	}

	#schedule(delayMs: number, planned = false): void {
		if (this.#retry !== null) clearTimeout(this.#retry);
		this.#planned = planned ? delayMs : null;
		this.#setStatus({ kind: 'waiting', delayMs });
		const generation = this.#generation;
		this.#retry = setTimeout(() => {
			this.#retry = null;
			if (generation === this.#generation) void this.#connect();
		}, delayMs);
	}
}
