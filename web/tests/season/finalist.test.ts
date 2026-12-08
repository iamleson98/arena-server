import { describe, expect, it } from 'vitest';
import { finalistStats, type FinalistGame } from '../../src/lib/server/season/finalist.ts';

let n = 0;
function game(white: number, black: number, over: Partial<FinalistGame> = {}): FinalistGame {
	n += 1;
	return {
		id: `g${n}`,
		tournamentId: 't1',
		whiteId: white,
		blackId: black,
		result: 'draw',
		moves: 40,
		durationMs: 300_000,
		moveTimesMs: null,
		accuracy: null,
		...over
	};
}

describe('finalistStats', () => {
	it('measures opponent concentration and repeated pairs', () => {
		const games = [
			game(1, 2),
			game(2, 1),
			game(1, 2, { tournamentId: 't2' }),
			game(1, 3),
			game(4, 3)
		];
		const r = finalistStats({ finalists: [2, 1], games, sessionNets: [] });
		const a = r.finalists[0];
		expect(a?.userId).toBe(1);
		expect(a).toMatchObject({
			games: 4,
			tournaments: 2,
			mostFrequentOpponent: { opponentId: 2, games: 3 },
			mostFrequentShare: 0.75
		});
		expect(a?.repeatedOpponents).toEqual([{ opponentId: 2, games: 3 }]);
		expect(r.finalists[1]?.repeatedOpponents).toEqual([{ opponentId: 1, games: 3 }]);
		expect(r.commonOpponents).toEqual([]);
	});

	it('lists short games won by the finalist, by loser', () => {
		const games = [
			game(1, 2, { result: 'white', moves: 9 }),
			game(2, 1, { result: 'black', durationMs: 29_999 }),
			game(1, 2, { result: 'white', moves: 10, durationMs: 30_000 }),
			game(2, 1, { result: 'white', moves: 5 })
		];
		const [a, b] = finalistStats({ finalists: [1, 2], games, sessionNets: [] }).finalists;
		expect(a?.shortWins).toEqual([
			{ loserId: 2, gameIds: [games[0]?.id, games[1]?.id].sort() }
		]);
		expect(b?.shortWins).toEqual([{ loserId: 1, gameIds: [games[3]?.id] }]);
	});

	it('computes move-time mean and population variance, and an accuracy summary', () => {
		const games = [
			game(1, 2, {
				moveTimesMs: { white: [1000, 3000], black: [500] },
				accuracy: { white: 90, black: 70 }
			}),
			game(2, 1, {
				moveTimesMs: { white: [100], black: [5000, 1000] },
				accuracy: { white: 80 }
			})
		];
		const a = finalistStats({ finalists: [1], games, sessionNets: [] }).finalists[0];
		// a's times: 1000, 3000, 5000, 1000 -> mean 2500, variance (2.25e6 + 0.25e6 + 6.25e6 + 2.25e6) / 4.
		expect(a).toMatchObject({
			moveTimeCount: 4,
			moveTimeMeanMs: 2500,
			moveTimeVarianceMs2: 2_750_000
		});
		expect(a?.accuracy).toEqual({ games: 1, mean: 90, min: 90, max: 90 });
		const none = finalistStats({ finalists: [326], games, sessionNets: [] }).finalists[0];
		expect(none).toMatchObject({
			games: 0,
			moveTimeMeanMs: null,
			moveTimeVarianceMs2: null,
			mostFrequentShare: 0
		});
	});

	it('finds common opponents and session-net overlaps between finalists', () => {
		const games = [game(1, 301), game(2, 301), game(1, 302), game(2, 1)];
		const sessionNets = [
			{ userId: 1, hash: 'h1' },
			{ userId: 1, hash: 'h2' },
			{ userId: 2, hash: 'h2' },
			{ userId: 3, hash: 'h2' }
		];
		const r = finalistStats({ finalists: [1, 2, 3], games, sessionNets });
		expect(r.commonOpponents).toEqual([{ a: 1, b: 2, opponentIds: [301] }]);
		expect(r.sessionOverlaps).toEqual([
			{ a: 1, b: 2, sharedHashes: ['h2'] },
			{ a: 1, b: 3, sharedHashes: ['h2'] },
			{ a: 2, b: 3, sharedHashes: ['h2'] }
		]);
	});

	it('skips unusable games instead of throwing', () => {
		const bad = [game(1, 1), game(1, 2, { moves: -1 }), game(1, 2, { durationMs: Number.NaN })];
		const r = finalistStats({ finalists: [1], games: bad, sessionNets: [] });
		expect(r.skippedGameIds).toEqual(bad.map((g) => g.id).sort());
		expect(r.finalists[0]?.games).toBe(0);
	});
});
