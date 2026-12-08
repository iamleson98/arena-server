// The lobby of a player socket (PROTOCOL §7): quick-pairing seeks, friend challenge links and the
// `start` of a new game. Follows the Svelte store contract like `GameStore`.
import type { ColourPref, Side } from './protocol.ts';
import type { ArenaSocket, SocketEvent } from './socket.ts';

export type TimeControl = {
	/** Initial time, seconds. */
	t: number;
	/** Increment, seconds. */
	i: number;
};

export type LobbyState = {
	/** An open seek; `id` once the server put it in its pool. */
	seeking: (TimeControl & { rated: boolean; id: number | null }) | null;
	/** The last seek ended without a game because it waited too long. */
	seekExpired: boolean;
	/** The friend link just created; the token is secret (it is the link). */
	challenge: (TimeControl & { rated: boolean; token: string; exp: number }) | null;
	/** Waiting for the answer to `challenge` or `challenge-accept`. */
	asking: 'challenge' | 'accept' | null;
	/** The user's live game (`hello.g` or the last `start`). */
	liveGame: string | null;
	/** The last game created for this user. */
	started: { g: string; col: Side } | null;
	/** The last lobby refusal; `seq` grows so the same code can be shown again. */
	error: { code: string; seq: number } | null;
};

/** Where the colour of a started game is remembered (a reload resumes it from `hello.g`). */
export type ColourStorage = Pick<Storage, 'getItem' | 'setItem'>;

const COLOUR_KEY = 'arena.colour.';

type Listener = (state: LobbyState) => void;

export class LobbyStore {
	readonly #socket: ArenaSocket;
	readonly #storage: ColourStorage | null;
	readonly #listeners = new Set<Listener>();
	#unlisten: (() => void) | null = null;
	#pendingChallenge: (TimeControl & { rated: boolean }) | null = null;
	#state: LobbyState = {
		seeking: null,
		seekExpired: false,
		challenge: null,
		asking: null,
		liveGame: null,
		started: null,
		error: null
	};

	constructor(socket: ArenaSocket, storage: ColourStorage | null = null) {
		this.#socket = socket;
		this.#storage = storage;
	}

	get state(): LobbyState {
		return this.#state;
	}

	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		listener(this.#state);
		return () => this.#listeners.delete(listener);
	}

	start(): void {
		if (this.#unlisten) return;
		this.#unlisten = this.#socket.on((event) => this.#onSocket(event));
		const hello = this.#socket.hello;
		if (hello) this.#set({ ...this.#state, liveGame: hello.g ?? null });
		this.#socket.start();
	}

	destroy(): void {
		this.#unlisten?.();
		this.#unlisten = null;
		this.#listeners.clear();
	}

	/** The colour this user plays in game `g`, if this browser saw its `start`. */
	colourOf(g: string): Side | null {
		const value = this.#storage?.getItem(COLOUR_KEY + g) ?? null;
		return value === 'w' || value === 'b' ? value : null;
	}

	/** Joins the quick-pairing pool of a time control. */
	seek(control: TimeControl, rated: boolean): boolean {
		const sent = this.#socket.send({ t: 'seek', d: { t: control.t, i: control.i, rated } });
		if (sent) {
			this.#set({
				...this.#state,
				seeking: { ...control, rated, id: null },
				seekExpired: false,
				error: null
			});
		}
		return sent;
	}

	cancelSeek(): void {
		this.#socket.send({ t: 'seek-cancel' });
		this.#set({ ...this.#state, seeking: null });
	}

	/** Creates a friend link; `challenge-created` brings its token. */
	challenge(control: TimeControl, rated: boolean, col: ColourPref = 'r'): boolean {
		const sent = this.#socket.send({
			t: 'challenge',
			d: { t: control.t, i: control.i, rated, col }
		});
		if (sent) {
			this.#pendingChallenge = { ...control, rated };
			this.#set({ ...this.#state, asking: 'challenge', challenge: null, error: null });
		}
		return sent;
	}

	/** Takes a friend link; `start` follows, or an `err`. */
	accept(token: string): boolean {
		const sent = this.#socket.send({ t: 'challenge-accept', d: { token } });
		if (sent) this.#set({ ...this.#state, asking: 'accept', error: null });
		return sent;
	}

	#set(state: LobbyState): void {
		this.#state = state;
		for (const listener of [...this.#listeners]) listener(state);
	}

	#onSocket(event: SocketEvent): void {
		if (event.type === 'hello') {
			this.#set({ ...this.#state, liveGame: event.hello.g ?? null });
			// A restart forgets seeks; repeating one keeps its place otherwise (idempotent).
			const seeking = this.#state.seeking;
			if (seeking && !event.hello.g) {
				this.#socket.send({
					t: 'seek',
					d: { t: seeking.t, i: seeking.i, rated: seeking.rated }
				});
			}
			return;
		}
		if (event.type !== 'frame') return;
		const frame = event.frame;
		switch (frame.t) {
			case 'seek-ok':
				if (this.#state.seeking) {
					this.#set({
						...this.#state,
						seeking: { ...this.#state.seeking, id: frame.d.id }
					});
				}
				return;
			case 'seek-end':
				this.#set({
					...this.#state,
					seeking: null,
					seekExpired: frame.d.why === 'expired'
				});
				return;
			case 'challenge-created': {
				const asked = this.#pendingChallenge;
				this.#pendingChallenge = null;
				if (!asked) return;
				this.#set({
					...this.#state,
					asking: null,
					challenge: { ...asked, token: frame.d.token, exp: frame.d.exp }
				});
				return;
			}
			case 'start':
				this.#storage?.setItem(COLOUR_KEY + frame.d.g, frame.d.col);
				this.#set({
					...this.#state,
					seeking: null,
					asking: null,
					liveGame: frame.d.g,
					started: { g: frame.d.g, col: frame.d.col }
				});
				return;
			case 'end':
				if (frame.d.g === this.#state.liveGame)
					this.#set({ ...this.#state, liveGame: null });
				return;
			case 'err':
				// Lobby refusals carry no game id; game refusals belong to the game's store.
				if (frame.d.g !== undefined) return;
				this.#pendingChallenge = null;
				this.#set({
					...this.#state,
					seeking: null,
					asking: null,
					error: { code: frame.d.c, seq: (this.#state.error?.seq ?? 0) + 1 }
				});
				return;
			default:
				return;
		}
	}
}
