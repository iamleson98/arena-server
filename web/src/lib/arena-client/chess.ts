// Positions and SAN from the UCI moves of the wire (chess.js, BSD-2-Clause). The server is the
// authority on legality; the client replays to draw the board and name the moves.
import { Chess, DEFAULT_POSITION, type Square } from 'chess.js';

export { DEFAULT_POSITION as START_FEN };

/** Splits a space-separated move list ("e2e4 e7e5"), tolerating extra spaces. */
export function splitMoves(moves: string): string[] {
	return moves.split(' ').filter((m) => m.length > 0);
}

/** "e7e8q" as chess.js move input; null when malformed. */
export function uciToMove(uci: string): { from: Square; to: Square; promotion?: string } | null {
	const match = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/.exec(uci);
	if (!match) return null;
	const [, from, to, promotion] = match;
	return promotion
		? { from: from as Square, to: to as Square, promotion }
		: { from: from as Square, to: to as Square };
}

/** Plays `uci` on `chess`; returns its SAN, or null when it is malformed or illegal. */
export function playUci(chess: Chess, uci: string): string | null {
	const move = uciToMove(uci);
	if (!move) return null;
	try {
		return chess.move(move).san;
	} catch {
		return null;
	}
}

export type Replay = {
	/** Position after every ply: index i is after i plies (0 = start). */
	fens: string[];
	sans: string[];
	/** False when a move did not replay (the lists stop before it). */
	ok: boolean;
};

/** Replays a game from the start. */
export function replay(moves: readonly string[]): Replay {
	const chess = new Chess();
	const fens = [chess.fen()];
	const sans: string[] = [];
	for (const uci of moves) {
		const san = playUci(chess, uci);
		if (san === null) return { fens, sans, ok: false };
		sans.push(san);
		fens.push(chess.fen());
	}
	return { fens, sans, ok: true };
}
