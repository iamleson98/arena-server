import { describe, expect, it } from 'vitest';
import {
	ArenaResultLine,
	GameLine,
	JoinRequest,
	RatingHistory,
	SwissResultLine,
	TeamMemberLine,
	UserProfile
} from '../../src/lib/server/lichess/schemas.ts';
import { buildFixtures } from '../mock-lichess/fixtures.ts';

// The fixtures stand in for Lichess in every test; they must satisfy the schemas the client
// uses, so a schema change that drifts from the recorded shape fails here first.
const data = buildFixtures();

describe('fixtures match the response schemas', () => {
	it('team members', () => {
		for (const member of data.members)
			expect(TeamMemberLine.safeParse(member).success).toBe(true);
	});

	it('join requests', () => {
		for (const request of data.requests)
			expect(JoinRequest.safeParse(request).success).toBe(true);
	});

	it('arena and swiss results', () => {
		for (const arena of data.arenas) {
			for (const line of arena.results)
				expect(ArenaResultLine.safeParse(line).success).toBe(true);
		}
		for (const swiss of data.swisses) {
			for (const line of swiss.results)
				expect(SwissResultLine.safeParse(line).success).toBe(true);
		}
	});

	it('games with clocks and accuracy', () => {
		const games = [...data.arenas, ...data.swisses].flatMap((t) => t.games);
		expect(games.length).toBeGreaterThan(0);
		for (const game of games) {
			const parsed = GameLine.safeParse(game);
			expect(parsed.success).toBe(true);
			expect(parsed.data?.clocks?.length).toBeGreaterThan(0);
			expect(parsed.data?.players.white.analysis?.accuracy).toBeTypeOf('number');
		}
	});

	it('user profiles and rating history', () => {
		for (const profile of data.profiles)
			expect(UserProfile.safeParse(profile).success).toBe(true);
		for (const history of Object.values(data.ratingHistory)) {
			expect(RatingHistory.safeParse(history).success).toBe(true);
		}
	});
});

describe('the schemas reject what the sync engine cannot use', () => {
	it('a result without a rank or username', () => {
		expect(
			ArenaResultLine.safeParse({ score: 1, rating: 1500, performance: 1500, username: 'a' })
				.success
		).toBe(false);
		expect(
			SwissResultLine.safeParse({
				rank: 1,
				points: 1,
				tieBreak: 0,
				rating: 1,
				performance: 1
			}).success
		).toBe(false);
	});

	it('flags only when Lichess sends them and ignores unknown fields', () => {
		const parsed = UserProfile.parse({
			id: 'a',
			username: 'A',
			tosViolation: true,
			brandNewField: 1
		});
		expect(parsed.tosViolation).toBe(true);
		expect(parsed.disabled).toBeUndefined();
		expect('brandNewField' in parsed).toBe(false);
	});

	it('a game with a bot opponent (no user)', () => {
		const game = structuredClone(data.arenas[0]!.games[0]!) as unknown as Record<
			string,
			unknown
		>;
		(game.players as Record<string, unknown>).black = { aiLevel: 3 };
		expect(GameLine.safeParse(game).success).toBe(false);
	});
});
