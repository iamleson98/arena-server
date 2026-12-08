import { describe, expect, it } from 'vitest';
import {
	fetchLive,
	arenaEndpoints,
	toPgn,
	type ArchivedGame
} from '../../src/lib/arena-client/pub.ts';

const game: ArchivedGame = {
	id: 'aB3dE5gH',
	w: '7',
	b: '9',
	wn: 'Ann "A"',
	bn: 'Bình',
	init: 30_000,
	inc: 300,
	rated: true,
	perf_name: 'blitz',
	start_ms: Date.UTC(2026, 11, 9, 13, 0, 0),
	end_ms: Date.UTC(2026, 11, 9, 13, 5, 0),
	st: 'mate',
	res: '1-0',
	rating: {
		state: 'applied',
		w: { before: 1500, rd: 60, delta: 8 },
		b: { before: 1490, rd: 60, delta: -8 }
	},
	moves: 'f2f3 e7e5 g2g4 d8h4',
	clk: [30_000, 29_900, 29_800, 29_500]
};

describe('pub', () => {
	it('writes PGN with SAN, clocks and escaped names', () => {
		const pgn = toPgn({ ...game, res: '0-1' }, 'https://chess.example.org');
		expect(pgn).toContain('[White "Ann \\"A\\""]');
		expect(pgn).toContain('[Black "Bình"]');
		expect(pgn).toContain('[Date "2026.12.09"]');
		expect(pgn).toContain('[TimeControl "300+3"]');
		expect(pgn).toContain('[WhiteElo "1500"]');
		expect(pgn).toContain(
			'1. f3 { [%clk 0:05:00] } e5 { [%clk 0:04:59] } 2. g4 { [%clk 0:04:58] } Qh4# { [%clk 0:04:55] } 0-1'
		);
	});

	it('keeps the valid rows of the live list and counts the others', async () => {
		const body = {
			updated_ms: 5,
			games: [
				{
					id: 'aB3dE5gH',
					w: { u: '7', name: 'a', r: 1500 },
					b: { u: '9', name: 'b', r: 1490 },
					init: 30000,
					inc: 300,
					ply: 4,
					last_move_age_ms: 900,
					extra: 1
				},
				{ id: 'x' }
			]
		};
		const fetcher = (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
		const list = await fetchLive(arenaEndpoints('https://play.example.org'), fetcher);
		expect(list.games.map((g) => g.id)).toEqual(['aB3dE5gH']);
		expect(list.invalid).toBe(1);
	});
});
