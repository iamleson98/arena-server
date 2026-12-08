import { describe, expect, it } from 'vitest';
import {
	choosePromotion,
	destsFrom,
	drop,
	EMPTY_UI,
	fenAfter,
	neighbour,
	onPosition,
	orientedSquares,
	premoveDests,
	readPosition,
	tap,
	toUci,
	type BoardContext,
	type BoardUi,
	type Side
} from '../../src/lib/features/board/logic.ts';

const ctxOf = (fen: string, movable: Side | null): BoardContext => ({
	position: readPosition(fen),
	movable
});
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

describe('board logic', () => {
	it('moves by tap-tap with legal destinations only', () => {
		const ctx = ctxOf(START, 'w');
		let out = tap(ctx, EMPTY_UI, 'e2');
		expect(out.ui.selected).toBe('e2');
		expect(destsFrom(ctx, 'e2')).toEqual(['e3', 'e4']);
		expect(tap(ctx, out.ui, 'e5').move).toBeNull();
		out = tap(ctx, out.ui, 'e4');
		expect(out.move).toEqual({ from: 'e2', to: 'e4' });
		expect(out.ui.selected).toBeNull();
	});

	it('moves by drag and ignores a drop on an illegal square or off the board', () => {
		const ctx = ctxOf(START, 'w');
		expect(drop(ctx, EMPTY_UI, 'g1', 'f3').move).toEqual({ from: 'g1', to: 'f3' });
		expect(drop(ctx, EMPTY_UI, 'g1', 'g3').move).toBeNull();
		expect(drop(ctx, EMPTY_UI, 'g1', null).move).toBeNull();
	});

	it('does nothing for a spectator or the opponent pieces', () => {
		expect(tap(ctxOf(START, null), EMPTY_UI, 'e2').ui.selected).toBeNull();
		expect(tap(ctxOf(START, 'w'), EMPTY_UI, 'e7').ui.selected).toBeNull();
	});

	it('castles with the king two-file step', () => {
		const fen = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
		const ctx = ctxOf(fen, 'w');
		expect(destsFrom(ctx, 'e1')).toEqual(expect.arrayContaining(['g1', 'c1']));
		const out = drop(ctx, EMPTY_UI, 'e1', 'g1');
		expect(out.move && toUci(out.move)).toBe('e1g1');
		expect(readPosition(fenAfter(fen, 'e1g1')).pieces.get('f1')?.type).toBe('r');
	});

	it('takes en passant', () => {
		const fen = 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3';
		const ctx = ctxOf(fen, 'w');
		expect(destsFrom(ctx, 'e5')).toEqual(expect.arrayContaining(['f6', 'e6']));
		const out = tap(ctx, tap(ctx, EMPTY_UI, 'e5').ui, 'f6');
		expect(out.move).toEqual({ from: 'e5', to: 'f6' });
		expect(readPosition(fenAfter(fen, 'e5f6')).pieces.has('f5')).toBe(false);
	});

	it('asks for the promotion piece, then plays it; cancel plays nothing', () => {
		const fen = '8/P6k/8/8/8/8/8/K7 w - - 0 1';
		const ctx = ctxOf(fen, 'w');
		const asked = drop(ctx, EMPTY_UI, 'a7', 'a8');
		expect(asked.move).toBeNull();
		expect(asked.ui.promotion).toEqual({ from: 'a7', to: 'a8', premove: false });
		// the board ignores taps while the picker is open
		expect(tap(ctx, asked.ui, 'a1').ui).toBe(asked.ui);
		const chosen = choosePromotion(asked.ui, 'n');
		expect(chosen.move && toUci(chosen.move)).toBe('a7a8n');
		expect(chosen.ui.promotion).toBeNull();
		expect(choosePromotion(asked.ui, null)).toEqual({ ui: EMPTY_UI, move: null });
	});

	it('holds one premove and plays it when the turn comes', () => {
		// white just played e4; black to move, white premoves Nf3
		const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
		const ctx = ctxOf(fen, 'w');
		let out = tap(ctx, tap(ctx, EMPTY_UI, 'g1').ui, 'f3');
		expect(out.move).toBeNull();
		expect(out.ui.premove).toEqual({ from: 'g1', to: 'f3' });
		// a second premove replaces the first: only one is held
		out = drop(ctx, out.ui, 'b1', 'c3');
		expect(out.ui.premove).toEqual({ from: 'b1', to: 'c3' });
		const after = ctxOf(fenAfter(fen, 'e7e5'), 'w');
		const played = onPosition(after, out.ui);
		expect(played.move).toEqual({ from: 'b1', to: 'c3' });
		expect(played.ui.premove).toBeNull();
	});

	it('drops a premove that is illegal when the turn comes', () => {
		const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
		const ui: BoardUi = { ...EMPTY_UI, premove: { from: 'e4', to: 'd5' } };
		const after = ctxOf(fenAfter(fen, 'e7e5'), 'w');
		expect(onPosition(after, ui)).toEqual({ ui: EMPTY_UI, move: null });
	});

	it('premoves a capture square and a promotion with its piece', () => {
		const fen = '8/1P5k/8/8/8/8/8/K7 b - - 0 1';
		const ctx = ctxOf(fen, 'w');
		expect(premoveDests(ctx.position, 'b7')).toEqual(
			expect.arrayContaining(['b8', 'a8', 'c8'])
		);
		const asked = drop(ctx, EMPTY_UI, 'b7', 'b8');
		expect(asked.ui.promotion?.premove).toBe(true);
		const chosen = choosePromotion(asked.ui, 'q');
		expect(chosen.move).toBeNull();
		expect(chosen.ui.premove).toEqual({ from: 'b7', to: 'b8', promotion: 'q' });
		const played = onPosition(ctxOf(fenAfter(fen, 'h7g7'), 'w'), chosen.ui);
		expect(played.move && toUci(played.move)).toBe('b7b8q');
	});

	it('premoves castling while king and rook stand on their squares', () => {
		const fen = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R b KQkq - 0 1';
		const dests = premoveDests(readPosition(fen), 'e1');
		expect(dests).toEqual(expect.arrayContaining(['g1', 'c1', 'd1', 'f1']));
	});

	it('clears everything when the user may no longer move', () => {
		const ui: BoardUi = { selected: 'e2', premove: { from: 'g1', to: 'f3' }, promotion: null };
		expect(onPosition(ctxOf(START, null), ui)).toEqual({ ui: EMPTY_UI, move: null });
	});

	it('reports the king in check', () => {
		const fen = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
		expect(readPosition(fen).check).toBe('e1');
		expect(readPosition(START).check).toBeNull();
	});

	it('orients squares and keyboard steps for both sides', () => {
		expect(orientedSquares('w')[0]![0]).toBe('a8');
		expect(orientedSquares('b')[0]![0]).toBe('h1');
		expect(neighbour('e4', 'w', 'up')).toBe('e5');
		expect(neighbour('e4', 'b', 'up')).toBe('e3');
		expect(neighbour('a1', 'w', 'left')).toBe('a1');
	});
});
