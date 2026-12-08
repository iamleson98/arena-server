import { describe, expect, it } from 'vitest';
import { finalistStats, type FinalistGame } from '../../src/lib/server/season/finalist.ts';

let n = 0;
function game(white: string, black: string, over: Partial<FinalistGame> = {}): FinalistGame {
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
			game('a', 'b'),
			game('b', 'a'),
			game('a', 'b', { tournamentId: 't2' }),
			game('a', 'c'),
			game('d', 'c')
		];
		const r = finalistStats({ finalists: ['b', 'a'], games, sessionNets: [] });
		const a = r.finalists[0];
		expect(a?.userId).toBe('a');
		expect(a).toMatchObject({
			games: 4,
			tournaments: 2,
			mostFrequentOpponent: { opponentId: 'b', games: 3 },
			mostFrequentShare: 0.75
		});
		expect(a?.repeatedOpponents).toEqual([{ opponentId: 'b', games: 3 }]);
		expect(r.finalists[1]?.repeatedOpponents).toEqual([{ opponentId: 'a', games: 3 }]);
		expect(r.commonOpponents).toEqual([]);
	});

	it('lists short games won by the finalist, by loser', () => {
		const games = [
			game('a', 'b', { result: 'white', moves: 9 }),
			game('b', 'a', { result: 'black', durationMs: 29_999 }),
			game('a', 'b', { result: 'white', moves: 10, durationMs: 30_000 }),
			game('b', 'a', { result: 'white', moves: 5 })
		];
		const [a, b] = finalistStats({ finalists: ['a', 'b'], games, sessionNets: [] }).finalists;
		expect(a?.shortWins).toEqual([
			{ loserId: 'b', gameIds: [games[0]?.id, games[1]?.id].sort() }
		]);
		expect(b?.shortWins).toEqual([{ loserId: 'a', gameIds: [games[3]?.id] }]);
	});

	it('computes move-time mean and population variance, and an accuracy summary', () => {
		const games = [
			game('a', 'b', {
				moveTimesMs: { white: [1000, 3000], black: [500] },
				accuracy: { white: 90, black: 70 }
			}),
			game('b', 'a', {
				moveTimesMs: { white: [100], black: [5000, 1000] },
				accuracy: { white: 80 }
			})
		];
		const a = finalistStats({ finalists: ['a'], games, sessionNets: [] }).finalists[0];
		// a's times: 1000, 3000, 5000, 1000 -> mean 2500, variance (2.25e6 + 0.25e6 + 6.25e6 + 2.25e6) / 4.
		expect(a).toMatchObject({
			moveTimeCount: 4,
			moveTimeMeanMs: 2500,
			moveTimeVarianceMs2: 2_750_000
		});
		expect(a?.accuracy).toEqual({ games: 1, mean: 90, min: 90, max: 90 });
		const none = finalistStats({ finalists: ['z'], games, sessionNets: [] }).finalists[0];
		expect(none).toMatchObject({
			games: 0,
			moveTimeMeanMs: null,
			moveTimeVarianceMs2: null,
			mostFrequentShare: 0
		});
	});

	it('finds common opponents and session-net overlaps between finalists', () => {
		const games = [game('a', 'x'), game('b', 'x'), game('a', 'y'), game('b', 'a')];
		const sessionNets = [
			{ userId: 'a', hash: 'h1' },
			{ userId: 'a', hash: 'h2' },
			{ userId: 'b', hash: 'h2' },
			{ userId: 'c', hash: 'h2' }
		];
		const r = finalistStats({ finalists: ['a', 'b', 'c'], games, sessionNets });
		expect(r.commonOpponents).toEqual([{ a: 'a', b: 'b', opponentIds: ['x'] }]);
		expect(r.sessionOverlaps).toEqual([
			{ a: 'a', b: 'b', sharedHashes: ['h2'] },
			{ a: 'a', b: 'c', sharedHashes: ['h2'] },
			{ a: 'b', b: 'c', sharedHashes: ['h2'] }
		]);
	});

	it('skips unusable games instead of throwing', () => {
		const bad = [
			game('a', 'a'),
			game('a', 'b', { moves: -1 }),
			game('a', 'b', { durationMs: Number.NaN })
		];
		const r = finalistStats({ finalists: ['a'], games: bad, sessionNets: [] });
		expect(r.skippedGameIds).toEqual(bad.map((g) => g.id).sort());
		expect(r.finalists[0]?.games).toBe(0);
	});
});
