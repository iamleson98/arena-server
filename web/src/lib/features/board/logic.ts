// What the board does with taps, drags, promotions and the one premove, as pure functions over
// a position (chess.js for legality). The component (Board.svelte) only renders and feeds
// pointer and keyboard input here, so the rules are tested without a DOM.
import { Chess, SQUARES, type Color, type PieceSymbol, type Square } from 'chess.js';

export type Side = 'w' | 'b';
export type Promotion = 'q' | 'r' | 'b' | 'n';
export type Piece = { type: PieceSymbol; color: Color };
export type BoardMove = { from: Square; to: Square; promotion?: Promotion };

export const PROMOTIONS: readonly Promotion[] = ['q', 'r', 'b', 'n'];

export type Position = {
	fen: string;
	pieces: ReadonlyMap<Square, Piece>;
	turn: Side;
	/** The king in check, if any. */
	check: Square | null;
	/** Legal destinations of the side to move, by origin square. */
	legal: ReadonlyMap<Square, readonly Square[]>;
};

export function toUci(move: BoardMove): string {
	return `${move.from}${move.to}${move.promotion ?? ''}`;
}

export function parseUci(uci: string): BoardMove | null {
	const match = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/.exec(uci);
	if (!match) return null;
	const [, from, to, promotion] = match;
	const move: BoardMove = { from: from as Square, to: to as Square };
	if (promotion) move.promotion = promotion as Promotion;
	return move;
}

/** Reads a FEN; an unreadable one gives an empty board with no moves. */
export function readPosition(fen: string): Position {
	let chess: Chess;
	try {
		chess = new Chess(fen);
	} catch {
		return { fen, pieces: new Map(), turn: 'w', check: null, legal: new Map() };
	}
	const pieces = new Map<Square, Piece>();
	let check: Square | null = null;
	const turn = chess.turn();
	for (const row of chess.board()) {
		for (const cell of row) {
			if (!cell) continue;
			pieces.set(cell.square, { type: cell.type, color: cell.color });
			if (cell.type === 'k' && cell.color === turn && chess.inCheck()) check = cell.square;
		}
	}
	const legal = new Map<Square, Square[]>();
	for (const move of chess.moves({ verbose: true })) {
		const list = legal.get(move.from) ?? [];
		if (!list.includes(move.to)) list.push(move.to);
		legal.set(move.from, list);
	}
	return { fen, pieces, turn, check, legal };
}

/** The position after a UCI move, or the same FEN when it does not apply. */
export function fenAfter(fen: string, uci: string): string {
	const move = parseUci(uci);
	if (!move) return fen;
	try {
		const chess = new Chess(fen);
		chess.move(move);
		return chess.fen();
	} catch {
		return fen;
	}
}

const file = (sq: Square) => sq.charCodeAt(0) - 97;
const rank = (sq: Square) => sq.charCodeAt(1) - 49;
const square = (f: number, r: number): Square | null =>
	f >= 0 && f < 8 && r >= 0 && r < 8
		? (`${String.fromCharCode(97 + f)}${r + 1}` as Square)
		: null;

const KNIGHT = [
	[1, 2],
	[2, 1],
	[2, -1],
	[1, -2],
	[-1, -2],
	[-2, -1],
	[-2, 1],
	[-1, 2]
];
const ROOK_DIRS = [
	[1, 0],
	[-1, 0],
	[0, 1],
	[0, -1]
];
const BISHOP_DIRS = [
	[1, 1],
	[1, -1],
	[-1, 1],
	[-1, -1]
];

/**
 * Where a piece may be premoved: its movement pattern on an empty board (the position will have
 * changed by the time it plays), pawn captures included, castling when king and rook still stand
 * on their squares. The premove is checked for legality when it is played.
 */
export function premoveDests(position: Position, from: Square): Square[] {
	const piece = position.pieces.get(from);
	if (!piece) return [];
	const f = file(from);
	const r = rank(from);
	const out: Square[] = [];
	const add = (sq: Square | null) => {
		if (sq && sq !== from && !out.includes(sq)) out.push(sq);
	};
	const slide = (dirs: number[][]) => {
		for (const [df, dr] of dirs) {
			for (let i = 1; i < 8; i++) add(square(f + df! * i, r + dr! * i));
		}
	};
	switch (piece.type) {
		case 'p': {
			const dir = piece.color === 'w' ? 1 : -1;
			add(square(f, r + dir));
			if (r === (piece.color === 'w' ? 1 : 6)) add(square(f, r + 2 * dir));
			add(square(f - 1, r + dir));
			add(square(f + 1, r + dir));
			break;
		}
		case 'n':
			for (const [df, dr] of KNIGHT) add(square(f + df!, r + dr!));
			break;
		case 'b':
			slide(BISHOP_DIRS);
			break;
		case 'r':
			slide(ROOK_DIRS);
			break;
		case 'q':
			slide([...ROOK_DIRS, ...BISHOP_DIRS]);
			break;
		case 'k': {
			for (const [df, dr] of [...ROOK_DIRS, ...BISHOP_DIRS]) add(square(f + df!, r + dr!));
			const home = piece.color === 'w' ? 0 : 7;
			if (f === 4 && r === home) {
				const rook = (sq: Square) => {
					const p = position.pieces.get(sq);
					return p?.type === 'r' && p.color === piece.color;
				};
				if (rook(square(7, home)!)) add(square(6, home));
				if (rook(square(0, home)!)) add(square(2, home));
			}
			break;
		}
	}
	return out;
}

/** True when moving the pawn on `from` to `to` reaches the last rank. */
export function isPromotion(position: Position, from: Square, to: Square): boolean {
	const piece = position.pieces.get(from);
	if (piece?.type !== 'p') return false;
	return rank(to) === (piece.color === 'w' ? 7 : 0);
}

export type BoardUi = {
	selected: Square | null;
	/** The one premove; played (or dropped when illegal) when the turn comes. */
	premove: BoardMove | null;
	/** Waiting for the promotion piece of a move or premove. */
	promotion: { from: Square; to: Square; premove: boolean } | null;
};

export const EMPTY_UI: BoardUi = { selected: null, premove: null, promotion: null };

export type BoardContext = {
	position: Position;
	/** The colour the user may move or premove; null for a spectator or a finished game. */
	movable: Side | null;
};

export type Outcome = { ui: BoardUi; move: BoardMove | null };

const myTurn = (ctx: BoardContext) => ctx.movable !== null && ctx.position.turn === ctx.movable;

/** Whether the piece on `sq` belongs to the user. */
export function isOwn(ctx: BoardContext, sq: Square): boolean {
	return ctx.movable !== null && ctx.position.pieces.get(sq)?.color === ctx.movable;
}

/** Destinations of the user's piece on `from`: legal moves on their turn, premoves otherwise. */
export function destsFrom(ctx: BoardContext, from: Square): readonly Square[] {
	if (!isOwn(ctx, from)) return [];
	return myTurn(ctx) ? (ctx.position.legal.get(from) ?? []) : premoveDests(ctx.position, from);
}

function attempt(ctx: BoardContext, ui: BoardUi, from: Square, to: Square): Outcome {
	const premove = !myTurn(ctx);
	if (isPromotion(ctx.position, from, to)) {
		return { ui: { ...ui, selected: null, promotion: { from, to, premove } }, move: null };
	}
	if (premove) return { ui: { ...ui, selected: null, premove: { from, to } }, move: null };
	return { ui: { ...ui, selected: null, premove: null }, move: { from, to } };
}

/** A tap (click, Enter or Space) on `sq`. */
export function tap(ctx: BoardContext, ui: BoardUi, sq: Square): Outcome {
	if (ui.promotion || ctx.movable === null) return { ui, move: null };
	if (ui.selected !== null) {
		if (sq === ui.selected) return { ui: { ...ui, selected: null }, move: null };
		if (destsFrom(ctx, ui.selected).includes(sq)) return attempt(ctx, ui, ui.selected, sq);
	}
	if (isOwn(ctx, sq)) return { ui: { ...ui, selected: sq }, move: null };
	// a tap elsewhere drops the selection and the premove
	return { ui: { ...ui, selected: null, premove: null }, move: null };
}

/** A piece dragged from `from` and released on `to` (null: off the board). */
export function drop(ctx: BoardContext, ui: BoardUi, from: Square, to: Square | null): Outcome {
	if (ui.promotion || ctx.movable === null) return { ui, move: null };
	if (to === null || to === from) return { ui, move: null };
	if (destsFrom(ctx, from).includes(to)) return attempt(ctx, ui, from, to);
	return { ui: { ...ui, selected: null }, move: null };
}

/** The promotion piece was chosen (null: cancelled). */
export function choosePromotion(ui: BoardUi, piece: Promotion | null): Outcome {
	const pending = ui.promotion;
	if (!pending) return { ui, move: null };
	const cleared = { ...ui, promotion: null };
	if (piece === null) return { ui: cleared, move: null };
	const move = { from: pending.from, to: pending.to, promotion: piece };
	if (pending.premove) return { ui: { ...cleared, premove: move }, move: null };
	return { ui: { ...cleared, premove: null }, move };
}

/**
 * The position changed: keep a selection only while it still holds the user's piece, drop
 * everything when the user may no longer move, and play the premove when the turn has come
 * (dropped when it is not legal there).
 */
export function onPosition(ctx: BoardContext, ui: BoardUi): Outcome {
	if (ctx.movable === null) return { ui: EMPTY_UI, move: null };
	let next = ui;
	if (next.selected !== null && !isOwn(ctx, next.selected)) next = { ...next, selected: null };
	const premove = next.premove;
	if (!premove || !myTurn(ctx)) return { ui: next, move: null };
	next = { ...next, premove: null };
	const legal = ctx.position.legal.get(premove.from)?.includes(premove.to) ?? false;
	if (!legal) return { ui: next, move: null };
	const promotion = isPromotion(ctx.position, premove.from, premove.to);
	if (promotion !== (premove.promotion !== undefined)) return { ui: next, move: null };
	if (next.selected === premove.from) next = { ...next, selected: null };
	return { ui: next, move: premove };
}

/** Every square from the user's point of view: rows top to bottom, files left to right. */
export function orientedSquares(orientation: Side): Square[][] {
	const rows: Square[][] = [];
	for (let row = 0; row < 8; row++) {
		const r = orientation === 'w' ? 7 - row : row;
		const cells: Square[] = [];
		for (let col = 0; col < 8; col++) {
			const f = orientation === 'w' ? col : 7 - col;
			cells.push(square(f, r)!);
		}
		rows.push(cells);
	}
	return rows;
}

/** True for a dark square. */
export function isDark(sq: Square): boolean {
	return (file(sq) + rank(sq)) % 2 === 0;
}

/** The square one step away in a screen direction, from the user's point of view. */
export function neighbour(
	sq: Square,
	orientation: Side,
	dir: 'up' | 'down' | 'left' | 'right'
): Square {
	const flip = orientation === 'w' ? 1 : -1;
	const [df, dr] = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0] }[dir];
	return square(file(sq) + df! * flip, rank(sq) + dr! * flip) ?? sq;
}

export { SQUARES };
export type { Square };
