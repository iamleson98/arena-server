// Small handwritten fixtures shaped after the official OpenAPI examples (docs/LICHESS.md).
// `tests/lichess/contract.test.ts` validates every one of them against the zod schemas.

export const FIXTURE_NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
export const TEAM_ID = 'arena-team';
export const ORGANIZER = 'arena-organizer';
export const MARKER = '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AB]';

export interface MockMember {
	id: string;
	name: string;
	title?: string;
	joinedTeamAt: number;
}

export interface MockResult {
	rank: number;
	score: number;
	rating: number;
	username: string;
	performance: number;
	title?: string;
	/** Sheet scores, one character per game; served only when `sheet=true` is asked. */
	scores?: string;
}

export interface MockSwissResult {
	rank: number;
	points: number;
	tieBreak: number;
	rating: number;
	username: string;
	performance: number;
	absent?: boolean;
}

export interface MockGame {
	id: string;
	rated: boolean;
	variant: string;
	speed: string;
	perf: string;
	createdAt: number;
	lastMoveAt: number;
	status: string;
	winner?: 'white' | 'black';
	players: {
		white: {
			user: { name: string; id: string };
			rating: number;
			analysis?: Record<string, number>;
		};
		black: {
			user: { name: string; id: string };
			rating: number;
			analysis?: Record<string, number>;
		};
	};
	clocks?: number[];
	moves?: string;
	analysis?: Record<string, number>[];
}

export interface MockArena {
	kind: 'arena';
	id: string;
	createdBy: string;
	fullName: string;
	minutes: number;
	clock: { limit: number; increment: number };
	startsAt: number;
	status: 10 | 20 | 30;
	description?: string;
	maxRating?: { perf: string; rating: number };
	/** The `conditions.*` fields of a tournament created or updated through the mock API. */
	conditions?: Record<string, string>;
	private?: boolean;
	results: MockResult[];
	/** What Lichess reports as the player count; independent of the streamed rows when set. */
	nbPlayers?: number;
	games: MockGame[];
}

export interface MockSwiss {
	kind: 'swiss';
	id: string;
	createdBy: string;
	name: string;
	startsAt: number;
	clock: { limit: number; increment: number };
	nbRounds: number;
	status: 'created' | 'started' | 'finished';
	description?: string;
	conditions?: Record<string, string>;
	private?: boolean;
	results: MockSwissResult[];
	games: MockGame[];
}

export interface MockProfile {
	id: string;
	username: string;
	title?: string;
	createdAt: number;
	seenAt: number;
	disabled?: boolean;
	tosViolation?: boolean;
	perfs: Record<
		string,
		{ games: number; rating: number; rd: number; prog: number; prov?: boolean }
	>;
}

export interface MockData {
	members: MockMember[];
	requests: {
		request: { teamId: string; userId: string; date: number; message?: string };
		user: MockProfile;
	}[];
	arenas: MockArena[];
	swisses: MockSwiss[];
	profiles: MockProfile[];
	ratingHistory: Record<string, { name: string; points: number[][] }[]>;
}

const profile = (id: string, rating: number, extra: Partial<MockProfile> = {}): MockProfile => ({
	id,
	username: id[0]!.toUpperCase() + id.slice(1),
	createdAt: Date.UTC(2020, 0, 1),
	seenAt: FIXTURE_NOW - 60_000,
	perfs: {
		blitz: { games: 500, rating, rd: 60, prog: 3 },
		rapid: { games: 120, rating: rating - 80, rd: 70, prog: -2 },
		storm: { games: 0, rating: 0, rd: 0, prog: 0 }
	},
	...extra
});

const game = (
	id: string,
	white: string,
	black: string,
	winner: 'white' | 'black' | undefined,
	at: number
): MockGame => ({
	id,
	rated: true,
	variant: 'standard',
	speed: 'blitz',
	perf: 'blitz',
	createdAt: at,
	lastMoveAt: at + 180_000,
	status: winner ? 'mate' : 'draw',
	winner,
	players: {
		white: {
			user: { name: white[0]!.toUpperCase() + white.slice(1), id: white },
			rating: 1700,
			analysis: { inaccuracy: 2, mistake: 1, blunder: 0, acpl: 31, accuracy: 88 }
		},
		black: {
			user: { name: black[0]!.toUpperCase() + black.slice(1), id: black },
			rating: 1680,
			analysis: { inaccuracy: 3, mistake: 1, blunder: 1, acpl: 45, accuracy: 79 }
		}
	},
	clocks: [18000, 18000, 17850, 17900, 17700, 17820],
	moves: 'e4 e5 Nf3 Nc6 Bb5 a6',
	analysis: [{ eval: 20 }, { eval: -15 }]
});

/** The default world: a finished portal arena, a running one, a manual one and a finished swiss. */
export function buildFixtures(now: number = FIXTURE_NOW): MockData {
	const hour = 3_600_000;
	const players = ['alice', 'bob', 'carol', 'dave'];
	return {
		members: [
			{ id: 'alice', name: 'Alice', title: 'FM', joinedTeamAt: now - 40 * hour },
			{ id: 'bob', name: 'Bob', joinedTeamAt: now - 30 * hour },
			{ id: 'carol', name: 'Carol', joinedTeamAt: now - 20 * hour },
			{ id: 'dave', name: 'Dave', joinedTeamAt: now - 10 * hour },
			{ id: 'eve', name: 'Eve', joinedTeamAt: now - 5 * hour }
		],
		requests: [
			{
				request: {
					teamId: TEAM_ID,
					userId: 'frank',
					date: now - hour,
					message: 'Hi, I joined the season'
				},
				user: profile('frank', 1500)
			}
		],
		arenas: [
			{
				kind: 'arena',
				id: 'fin00001',
				createdBy: ORGANIZER,
				fullName: 'Weekly Blitz Arena',
				minutes: 60,
				clock: { limit: 180, increment: 0 },
				startsAt: now - 26 * hour,
				status: 30,
				description: `${MARKER} Season arena`,
				maxRating: { perf: 'blitz', rating: 1800 },
				results: players.map((id, i) => ({
					rank: i + 1,
					score: 30 - i * 6,
					rating: 1700 - i * 20,
					username: id[0]!.toUpperCase() + id.slice(1),
					performance: 1750 - i * 40,
					scores: ['22020', '2020', '200', '00'][i],
					...(id === 'alice' ? { title: 'FM' } : {})
				})),
				games: [
					game('g0000001', 'alice', 'bob', 'white', now - 25 * hour),
					game('g0000002', 'carol', 'dave', 'black', now - 25 * hour),
					game('g0000003', 'bob', 'carol', undefined, now - 25 * hour)
				]
			},
			{
				kind: 'arena',
				id: 'run00001',
				createdBy: ORGANIZER,
				fullName: 'Evening Blitz Arena',
				minutes: 90,
				clock: { limit: 180, increment: 2 },
				startsAt: now - 30 * 60_000,
				status: 20,
				description: '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AC] Running now',
				results: players.slice(0, 3).map((id, i) => ({
					rank: i + 1,
					score: 12 - i * 3,
					rating: 1700 - i * 20,
					username: id[0]!.toUpperCase() + id.slice(1),
					performance: 1720 - i * 30
				})),
				games: []
			},
			{
				kind: 'arena',
				id: 'man00001',
				createdBy: 'somebody-else',
				fullName: 'Hand made Arena',
				minutes: 60,
				clock: { limit: 300, increment: 0 },
				startsAt: now - 50 * hour,
				status: 30,
				results: [{ rank: 1, score: 20, rating: 1500, username: 'Eve', performance: 1600 }],
				games: []
			}
		],
		swisses: [
			{
				kind: 'swiss',
				id: 'swiss001',
				createdBy: ORGANIZER,
				name: 'Monthly Swiss',
				startsAt: now - 72 * hour,
				clock: { limit: 600, increment: 5 },
				nbRounds: 3,
				status: 'finished',
				results: [
					{
						rank: 1,
						points: 3,
						tieBreak: 4.5,
						rating: 1700,
						username: 'Alice',
						performance: 1850
					},
					{
						rank: 2,
						points: 2,
						tieBreak: 3,
						rating: 1680,
						username: 'Bob',
						performance: 1760
					},
					{
						rank: 3,
						points: 0.5,
						tieBreak: 1,
						rating: 1660,
						username: 'Carol',
						performance: 1500,
						absent: true
					}
				],
				games: [game('s0000001', 'alice', 'bob', 'white', now - 71 * hour)]
			}
		],
		profiles: [
			profile('alice', 1700, { title: 'FM' }),
			profile('bob', 1680),
			profile('carol', 1660),
			profile('dave', 1640),
			profile('eve', 1500),
			profile('frank', 1500)
		],
		ratingHistory: Object.fromEntries(
			['alice', 'bob', 'carol', 'dave'].map((id, i) => [
				id,
				[
					{ name: 'Bullet', points: [] },
					{
						name: 'Blitz',
						points: [
							[2026, 8, 1, 1600 + i * 10],
							[2026, 9, 20, 1750 + i * 10],
							[2026, 10, 10, 1700 + i * 10]
						]
					}
				]
			])
		)
	};
}
