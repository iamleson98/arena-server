// One game as a client sees it (player, spectator or guest): a pure reducer over the server
// frames of PROTOCOL §3, and a small store that wires it to a socket. Event order follows `v`:
// a duplicate is ignored, a gap asks for `resync` (a `full` answers and its `v` is adopted). The
// archived `end` (`arch: true`) is final and its `v` is ignored entirely.
import { Chess } from 'chess.js';
import type { ClockSnapshot } from './clock.ts';
import { playUci, replay, splitMoves, START_FEN } from './chess.ts';
import type { GameCommand, RatingFrame, RematchFrame, ServerFrame, Side } from './protocol.ts';
import type { ArenaSocket, SocketEvent } from './socket.ts';

export type GamePhase =
	/** Waiting for the first `full` (or the archived `end`). */
	| 'connecting'
	| 'live'
	| 'ended'
	/** The server holds no such game (`err gone`, after one retry for a game seen running). */
	| 'gone'
	/** A guest asked for an unrated game. */
	| 'private';

export type PlayerInfo = { name: string; rating: number; on: boolean };
export type GameResult = { st: string; res: string; archived: boolean };

export type GameState = {
	id: string;
	phase: GamePhase;
	/** The last event `v` adopted; null before the first `full`. */
	v: number | null;
	rated: boolean | null;
	/** Initial time and increment, centiseconds. */
	control: { init: number; inc: number } | null;
	players: { w: PlayerInfo; b: PlayerInfo } | null;
	/** This viewer's colour when it plays the game. */
	me: Side | null;
	moves: string[];
	sans: string[];
	/** Position after every ply (index 0 = start). */
	fens: string[];
	clock: ClockSnapshot | null;
	offers: { w: boolean; b: boolean };
	/** Seconds until the present side may claim the abandonment, as of monotonic `at`. */
	claim: { secs: number; at: number } | null;
	result: GameResult | null;
	spec: number | null;
	rating: RatingFrame | null;
	rematch: RematchFrame | null;
	resyncing: boolean;
	goneRetried: boolean;
	/** Another socket of the user took over (`err displaced`): this one only watches. */
	displaced: boolean;
	/** A move sent and not yet acknowledged (shown on the board meanwhile). */
	pending: string | null;
	/** The last refusal for this game; `seq` grows so the same code can be shown again. */
	error: { code: string; seq: number } | null;
};

export type GameEffect =
	| { type: 'resync'; v: number }
	/** `sub` again after `delayMs` (0: now). */
	| { type: 'resubscribe'; delayMs: number }
	/** `sub` again after a random 5-10 s (a refused `sub`: capacity or busy). */
	| { type: 'resubscribe-later' }
	| { type: 'moved'; uci: string; san: string; ply: number; capture: boolean; check: boolean }
	| { type: 'ended'; result: GameResult };

/** Delay of the single retry of a `sub` answered `gone` for a game seen running (PROTOCOL §4). */
export const GONE_RETRY_MS = 3000;

/** Codes that refuse a move (the pending move is dropped). */
const MOVE_REFUSALS = new Set([
	'turn',
	'illegal',
	'badmove',
	'stale',
	'over',
	'paused',
	'busy',
	'notplayer',
	'gone',
	'displaced'
]);

export function initialGameState(id: string, me: Side | null = null): GameState {
	return {
		id,
		phase: 'connecting',
		v: null,
		rated: null,
		control: null,
		players: null,
		me,
		moves: [],
		sans: [],
		fens: [START_FEN],
		clock: null,
		offers: { w: false, b: false },
		claim: null,
		result: null,
		spec: null,
		rating: null,
		rematch: null,
		resyncing: false,
		goneRetried: false,
		displaced: false,
		pending: null,
		error: null
	};
}

/** The side to move after `plies` plies. */
export function sideToMove(plies: number): Side {
	return plies % 2 === 0 ? 'w' : 'b';
}

type Order = 'apply' | 'duplicate' | 'gap';

function order(state: GameState, v: number): Order {
	if (state.v === null || v <= state.v) return 'duplicate';
	return v === state.v + 1 ? 'apply' : 'gap';
}

/** Our colour from the players' names when the server did not tell it (`hello.g` resume). */
function colourByName(
	players: { w: PlayerInfo; b: PlayerInfo },
	selfName: string | null
): Side | null {
	if (selfName === null) return null;
	const w = players.w.name === selfName;
	const b = players.b.name === selfName;
	return w !== b ? (w ? 'w' : 'b') : null;
}

export type ReduceContext = {
	/** The monotonic time now (ms). */
	mono: number;
	/** The display name of this socket's user (`hello.name`); null for a guest. */
	selfName: string | null;
};

type Reduced = { state: GameState; effects: GameEffect[] };

function resync(state: GameState, effects: GameEffect[]): Reduced {
	if (state.resyncing || state.v === null) return { state, effects };
	return { state: { ...state, resyncing: true }, effects: [{ type: 'resync', v: state.v }] };
}

function finish(
	state: GameState,
	st: string,
	res: string,
	c: { w: number; b: number },
	archived: boolean,
	before: GamePhase = state.phase
): Reduced {
	const result = { st, res, archived };
	return {
		state: {
			...state,
			phase: 'ended',
			result,
			clock: { w: c.w, b: c.b, run: null, ts: null },
			offers: { w: false, b: false },
			claim: null,
			pending: null
		},
		// only a result seen happening is announced, not one found on arrival
		effects: before === 'live' ? [{ type: 'ended', result }] : []
	};
}

/** Applies one server frame to the game; frames of other games leave it unchanged. */
export function reduceGame(state: GameState, frame: ServerFrame, ctx: ReduceContext): Reduced {
	const none: GameEffect[] = [];
	if (!('g' in frame.d) || frame.d.g !== state.id) return { state, effects: none };
	switch (frame.t) {
		case 'full': {
			const d = frame.d;
			const moves = splitMoves(d.moves);
			const played = replay(moves);
			const players = {
				w: { name: d.w.u, rating: d.w.r, on: d.w.on },
				b: { name: d.b.u, rating: d.b.r, on: d.b.on }
			};
			const next: GameState = {
				...state,
				phase: 'live',
				v: d.v,
				rated: d.rated,
				control: { init: d.c.init, inc: d.c.inc },
				players,
				me: state.me ?? colourByName(players, ctx.selfName),
				moves: moves.slice(0, played.sans.length),
				sans: played.sans,
				fens: played.fens,
				clock: { w: d.c.w, b: d.c.b, run: d.c.run, ts: d.c.ts },
				offers: { w: d.off === 'w', b: d.off === 'b' },
				spec: d.spec,
				resyncing: false,
				goneRetried: false,
				pending: null
			};
			if (d.st !== 'started') return finish(next, d.st, d.res, d.c, false, state.phase);
			return { state: { ...next, result: null }, effects: none };
		}
		case 'move': {
			const d = frame.d;
			const o = order(state, d.v);
			if (o === 'duplicate') return { state, effects: none };
			if (o === 'gap') return resync(state, none);
			const chess = new Chess(state.fens[state.fens.length - 1]);
			const san = playUci(chess, d.u);
			// A move that does not replay means our position is wrong: ask for the truth.
			if (san === null) return resync(state, none);
			const ply = state.moves.length + 1;
			return {
				state: {
					...state,
					v: d.v,
					moves: [...state.moves, d.u],
					sans: [...state.sans, d.s],
					fens: [...state.fens, chess.fen()],
					clock: { w: d.c.w, b: d.c.b, run: ply >= 2 ? sideToMove(ply) : null, ts: d.ts },
					pending: null
				},
				effects: [
					{
						type: 'moved',
						uci: d.u,
						san: d.s,
						ply,
						capture: d.s.includes('x'),
						check: d.s.endsWith('+') || d.s.endsWith('#')
					}
				]
			};
		}
		case 'offer': {
			const d = frame.d;
			const o = order(state, d.v);
			if (o === 'duplicate') return { state, effects: none };
			if (o === 'gap') return resync(state, none);
			return {
				state: { ...state, v: d.v, offers: { ...state.offers, [d.by]: d.on } },
				effects: none
			};
		}
		case 'clock': {
			if (state.v === null || state.phase !== 'live') return { state, effects: none };
			const d = frame.d;
			return {
				state: { ...state, clock: { w: d.c.w, b: d.c.b, run: d.run, ts: d.ts } },
				effects: none
			};
		}
		case 'presence': {
			if (state.players === null) return { state, effects: none };
			const d = frame.d;
			return {
				state: {
					...state,
					players: {
						w: { ...state.players.w, on: d.w },
						b: { ...state.players.b, on: d.b }
					},
					claim: d.claim === undefined ? null : { secs: d.claim, at: ctx.mono }
				},
				effects: none
			};
		}
		case 'end': {
			const d = frame.d;
			// The archived result is final: its `v` is not an event count, never compared.
			if (d.arch === true) return finish(state, d.st, d.res, d.c, true);
			const o = order(state, d.v);
			if (o === 'duplicate') return { state, effects: none };
			if (o === 'gap') return resync(state, none);
			return finish({ ...state, v: d.v }, d.st, d.res, d.c, false);
		}
		case 'rating':
			return { state: { ...state, rating: frame.d }, effects: none };
		case 'rematch':
			return { state: { ...state, rematch: frame.d }, effects: none };
		case 'err': {
			const code = frame.d.c;
			const error = { code, seq: (state.error?.seq ?? 0) + 1 };
			const pending = MOVE_REFUSALS.has(code) ? null : state.pending;
			if (code === 'gone') {
				if (state.phase === 'ended') return { state: { ...state, pending }, effects: none };
				if (state.v !== null && !state.goneRetried) {
					return {
						state: { ...state, goneRetried: true, pending },
						effects: [{ type: 'resubscribe', delayMs: GONE_RETRY_MS }]
					};
				}
				return { state: { ...state, phase: 'gone', pending }, effects: none };
			}
			if (code === 'private') return { state: { ...state, phase: 'private' }, effects: none };
			if ((code === 'capacity' || code === 'busy') && state.v === null) {
				// the `sub` itself was refused: its slot is free, try again later
				return { state: { ...state, error }, effects: [{ type: 'resubscribe-later' }] };
			}
			if (code === 'displaced') {
				return { state: { ...state, displaced: true, pending, error }, effects: none };
			}
			return { state: { ...state, pending, error }, effects: none };
		}
		default:
			return { state, effects: none };
	}
}

type Listener = (state: GameState) => void;
type EffectListener = (effect: GameEffect) => void;

/**
 * A game on a socket. Follows the Svelte store contract (`subscribe` calls back at once), so a
 * component can read it with `$store` or copy it into `$state`.
 */
export class GameStore {
	readonly id: string;
	readonly #socket: ArenaSocket;
	#state: GameState;
	readonly #listeners = new Set<Listener>();
	readonly #effectListeners = new Set<EffectListener>();
	#unlisten: (() => void) | null = null;
	#retry: ReturnType<typeof setTimeout> | null = null;

	constructor(socket: ArenaSocket, id: string, options: { colour?: Side | null } = {}) {
		this.id = id;
		this.#socket = socket;
		this.#state = initialGameState(id, options.colour ?? null);
	}

	get state(): GameState {
		return this.#state;
	}

	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		listener(this.#state);
		return () => this.#listeners.delete(listener);
	}

	/** Moves, results and other effects for sounds and notices. */
	onEffect(listener: EffectListener): () => void {
		this.#effectListeners.add(listener);
		return () => this.#effectListeners.delete(listener);
	}

	start(): void {
		if (this.#unlisten) return;
		this.#unlisten = this.#socket.on((event) => this.#onSocket(event));
		this.#socket.watch(this.id);
		this.#socket.start();
	}

	destroy(): void {
		this.#unlisten?.();
		this.#unlisten = null;
		if (this.#retry !== null) clearTimeout(this.#retry);
		this.#retry = null;
		this.#socket.unwatch(this.id);
		this.#listeners.clear();
		this.#effectListeners.clear();
	}

	/** Whether this viewer may move now (its turn, a live game, nothing pending). */
	canMove(): boolean {
		const s = this.#state;
		return (
			s.phase === 'live' &&
			s.me !== null &&
			!s.displaced &&
			s.pending === null &&
			sideToMove(s.moves.length) === s.me
		);
	}

	/** Sends a move (UCI) with the lag claim and the last `v` seen; false when not sent. */
	move(uci: string): boolean {
		if (!this.canMove()) return false;
		const s = this.#state;
		const l = this.#socket.lagClaimCs();
		const sent = this.#socket.send({
			t: 'move',
			d:
				l === undefined
					? { g: this.id, u: uci, v: s.v ?? 0 }
					: { g: this.id, u: uci, l, v: s.v ?? 0 }
		});
		if (sent) this.#set({ ...s, pending: uci });
		return sent;
	}

	/** resign, abort, draw-*, claim-*, flag and the rematch frames. */
	command(t: GameCommand): boolean {
		return this.#socket.send({ t, d: { g: this.id } });
	}

	#set(state: GameState): void {
		this.#state = state;
		for (const listener of [...this.#listeners]) listener(state);
	}

	#onSocket(event: SocketEvent): void {
		if (event.type !== 'frame') return;
		const { state, effects } = reduceGame(this.#state, event.frame, {
			mono: this.#socket.clock.mono(),
			selfName: this.#socket.hello?.name ?? null
		});
		if (state !== this.#state) this.#set(state);
		for (const effect of effects) this.#run(effect);
	}

	#run(effect: GameEffect): void {
		switch (effect.type) {
			case 'resync':
				this.#socket.send({ t: 'resync', d: { g: this.id, v: effect.v } });
				break;
			case 'resubscribe':
				if (this.#retry !== null) clearTimeout(this.#retry);
				this.#retry = setTimeout(() => {
					this.#retry = null;
					this.#socket.resubscribe(this.id);
				}, effect.delayMs);
				break;
			case 'resubscribe-later':
				this.#socket.resubscribeLater(this.id);
				break;
			default:
				for (const listener of [...this.#effectListeners]) listener(effect);
		}
	}
}
