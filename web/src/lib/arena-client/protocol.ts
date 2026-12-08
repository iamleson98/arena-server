// Wire protocol v1 of arena-server (docs/PROTOCOL.md in the arena-server repository): the frames
// a browser receives, parsed with zod at the boundary. Unknown fields are ignored; a frame whose
// required fields are missing or mistyped is dropped (and counted by the socket), never thrown.
import { z } from 'zod';

export type Side = 'w' | 'b';

const side = z.enum(['w', 'b']);
const gameId = z.string().regex(/^[0-9A-Za-z]{8}$/);
const cs = z.number().int();
const ms = z.number();

/** A game id: 8 base62 characters (PROTOCOL §1). */
export function isGameId(value: string): boolean {
	return gameId.safeParse(value).success;
}

const player = z.object({ u: z.string(), r: z.number(), on: z.boolean() });
const ratingSide = z.object({
	u: z.string(),
	before: z.number(),
	after: z.number(),
	rd: z.number(),
	delta: z.number()
});

const schemas = {
	hello: z.object({
		v: z.number(),
		guest: z.boolean().optional(),
		u: z.string().optional(),
		name: z.string().optional(),
		resume: z.string().optional(),
		exp: ms.optional(),
		ts: ms,
		hb: ms,
		idle: ms,
		g: gameId.optional()
	}),
	n: z.object({ ts: ms, resume: z.string().optional(), exp: ms.optional() }),
	start: z.object({ g: gameId, col: side }),
	'seek-ok': z.object({ id: z.number() }),
	'seek-end': z.object({ why: z.enum(['cancel', 'expired']) }),
	rematch: z.object({
		g: gameId,
		by: side,
		on: z.boolean(),
		exp: ms.optional(),
		why: z.enum(['decline', 'cancel', 'expired', 'playing']).optional()
	}),
	'challenge-created': z.object({
		id: z.number(),
		token: z.string().regex(/^[0-9a-f]{32}$/),
		exp: ms
	}),
	full: z.object({
		g: gameId,
		v: z.number().int(),
		rated: z.boolean(),
		w: player,
		b: player,
		moves: z.string(),
		c: z.object({
			w: cs,
			b: cs,
			init: cs,
			inc: cs,
			run: side.nullable(),
			ts: ms
		}),
		st: z.string(),
		res: z.string(),
		off: side.nullable(),
		spec: z.number().int()
	}),
	move: z.object({
		g: gameId,
		v: z.number().int(),
		u: z.string().min(4).max(5),
		s: z.string(),
		c: z.object({ w: cs, b: cs }),
		ts: ms
	}),
	clock: z.object({
		g: gameId,
		c: z.object({ w: cs, b: cs }),
		run: side.nullable(),
		ts: ms
	}),
	offer: z.object({
		g: gameId,
		v: z.number().int(),
		k: z.string(),
		by: side,
		on: z.boolean()
	}),
	presence: z.object({
		g: gameId,
		w: z.boolean(),
		b: z.boolean(),
		claim: z.number().optional()
	}),
	end: z.object({
		g: gameId,
		v: z.number().int(),
		st: z.string(),
		res: z.string(),
		c: z.object({ w: cs, b: cs }),
		arch: z.boolean().optional()
	}),
	rating: z.object({
		g: gameId,
		perf: z.string(),
		st: z.enum(['applied', 'failed']),
		w: ratingSide.optional(),
		b: ratingSide.optional()
	}),
	reconnect: z.object({ after_ms: z.number().nonnegative() }),
	err: z.object({ g: gameId.optional(), c: z.string(), m: z.string().optional() })
};

type Schemas = typeof schemas;
export type ServerFrameType = keyof Schemas;
export type FrameData<T extends ServerFrameType> = z.infer<Schemas[T]>;
/** A parsed server frame, discriminated by `t`. */
export type ServerFrame = { [T in ServerFrameType]: { t: T; d: FrameData<T> } }[ServerFrameType];

export type Hello = FrameData<'hello'>;
export type FullFrame = FrameData<'full'>;
export type MoveFrame = FrameData<'move'>;
export type EndFrame = FrameData<'end'>;
export type RatingFrame = FrameData<'rating'>;
export type RatingSide = z.infer<typeof ratingSide>;
export type RematchFrame = FrameData<'rematch'>;
export type ErrFrame = FrameData<'err'>;

export type ParseResult =
	| { kind: 'frame'; frame: ServerFrame }
	/** A frame type this client does not know: ignored (PROTOCOL §1). */
	| { kind: 'unknown' }
	/** Not JSON, or a known type with missing or mistyped fields. */
	| { kind: 'invalid'; t: string | null };

const envelope = z.object({ t: z.string(), d: z.unknown().optional() });

/** Parses one text frame. */
export function parseServerFrame(text: string): ParseResult {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return { kind: 'invalid', t: null };
	}
	const outer = envelope.safeParse(json);
	if (!outer.success) return { kind: 'invalid', t: null };
	const t = outer.data.t;
	if (!Object.hasOwn(schemas, t)) return { kind: 'unknown' };
	const schema = schemas[t as ServerFrameType];
	const inner = schema.safeParse(outer.data.d ?? {});
	if (!inner.success) return { kind: 'invalid', t };
	return { kind: 'frame', frame: { t, d: inner.data } as ServerFrame };
}

/** Rematch, draw and the other one-game commands (PROTOCOL §2). */
export type GameCommand =
	| 'resign'
	| 'abort'
	| 'draw-offer'
	| 'draw-accept'
	| 'draw-decline'
	| 'claim-draw'
	| 'flag'
	| 'claim-abandon'
	| 'rematch-offer'
	| 'rematch-accept'
	| 'rematch-decline';

export type ColourPref = 'w' | 'b' | 'r';

/** Every frame the browser sends. */
export type ClientFrame =
	| { t: 'auth'; d: { ticket: string } | { resume: string } }
	| { t: 'p' }
	| { t: 'sub' | 'unsub'; d: { k: 'game'; id: string } }
	| { t: 'move'; d: { g: string; u: string; l?: number; v?: number } }
	| { t: GameCommand; d: { g: string } }
	| { t: 'resync'; d: { g: string; v: number } }
	| { t: 'seek'; d: { t: number; i: number; rated?: boolean; col?: ColourPref } }
	| { t: 'seek-cancel' }
	| {
			t: 'challenge';
			d: { to?: string; t: number; i: number; rated?: boolean; col?: ColourPref };
	  }
	| { t: 'challenge-accept'; d: { token: string } };

/** Error codes of `err` (PROTOCOL §3 and §7); the client localises them. */
export const ERROR_CODES = [
	'gone',
	'notplayer',
	'over',
	'turn',
	'illegal',
	'badmove',
	'stale',
	'paused',
	'tooearly',
	'offerpending',
	'nooffer',
	'notabortable',
	'noclaim',
	'cooldown',
	'notflagged',
	'claimearly',
	'present',
	'away',
	'displaced',
	'busy',
	'capacity',
	'private',
	'already-playing',
	'bad-time-control',
	'rate-limited',
	'no-such-challenge',
	'no-rematch'
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export function isErrorCode(code: string): code is ErrorCode {
	return (ERROR_CODES as readonly string[]).includes(code);
}

/** Close codes with a meaning for the client (PROTOCOL §5.5). */
export const CLOSE = {
	restart: 1012,
	malformed: 4400,
	unauthorized: 4401,
	denied: 4403,
	slow: 4408,
	displaced: 4409,
	rateLimited: 4429,
	busy: 4503
} as const;

/** `retry-after=<seconds>` from a 4503 close reason, in ms; null when absent. */
export function retryAfterMs(reason: string | undefined): number | null {
	const match = /retry-after=(\d+)/.exec(reason ?? '');
	return match ? Number(match[1]) * 1000 : null;
}

/** Result statuses of `end` (PROTOCOL §3). */
export const END_STATUSES = [
	'mate',
	'resign',
	'stalemate',
	'draw',
	'repetition',
	'fifty',
	'insufficient',
	'timeout',
	'outoftime',
	'aborted',
	'noStart',
	'abandon'
] as const;
export type EndStatus = (typeof END_STATUSES)[number];

export function isEndStatus(st: string): st is EndStatus {
	return (END_STATUSES as readonly string[]).includes(st);
}
