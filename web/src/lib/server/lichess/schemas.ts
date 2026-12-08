import { z } from 'zod';

// One schema per Lichess response (docs/LICHESS.md). Unknown fields are stripped, required
// fields are the ones the sync engine relies on; a line that fails is counted and skipped.

const lichessId = z.string().min(1);
const epochMs = z.number().int().nonnegative();

export const TeamMemberLine = z.object({
	id: lichessId,
	name: z.string().min(1),
	title: z.string().optional(),
	joinedTeamAt: epochMs.optional()
});
export type TeamMemberLine = z.infer<typeof TeamMemberLine>;

const Perfs = z.record(
	z.string(),
	z.object({
		games: z.number().optional(),
		rating: z.number().optional(),
		/** Rating change over the last 12 games; the only trend the users response carries. */
		prog: z.number().optional(),
		prov: z.boolean().optional()
	})
);

export const UserProfile = z.object({
	id: lichessId,
	username: z.string().min(1),
	title: z.string().optional(),
	createdAt: epochMs.optional(),
	seenAt: epochMs.optional(),
	disabled: z.boolean().optional(),
	tosViolation: z.boolean().optional(),
	verified: z.boolean().optional(),
	perfs: Perfs.optional()
});
export type UserProfile = z.infer<typeof UserProfile>;

export const JoinRequest = z.object({
	request: z.object({
		teamId: lichessId,
		userId: lichessId,
		date: epochMs,
		message: z.string().optional()
	}),
	user: UserProfile
});
export type JoinRequest = z.infer<typeof JoinRequest>;

export const OkResponse = z.object({ ok: z.boolean() });

const Clock = z.object({ limit: z.number().int().nonnegative(), increment: z.number().int() });
const RatingCondition = z.object({ perf: z.string().optional(), rating: z.number().int() });

/** `GET /api/team/{id}/arena` (status is 10 created, 20 started, 30 finished). */
export const ArenaListItem = z.object({
	id: lichessId,
	createdBy: z.string(),
	fullName: z.string(),
	minutes: z.number().int(),
	clock: Clock,
	rated: z.boolean(),
	nbPlayers: z.number().int().nonnegative(),
	startsAt: epochMs,
	finishesAt: epochMs,
	status: z.union([z.literal(10), z.literal(20), z.literal(30)]),
	perf: z.object({ key: z.string() }),
	maxRating: RatingCondition.optional(),
	minRating: RatingCondition.optional(),
	minRatedGames: z.object({ nb: z.number().int() }).optional(),
	minAccountAgeInDays: z.number().int().optional(),
	botsAllowed: z.boolean().optional(),
	onlyTitled: z.boolean().optional(),
	teamMember: z.string().optional(),
	private: z.boolean().optional()
});
export type ArenaListItem = z.infer<typeof ArenaListItem>;

/** `GET /api/team/{id}/swiss`. */
export const SwissListItem = z.object({
	id: lichessId,
	createdBy: z.string(),
	name: z.string(),
	startsAt: z.string(),
	clock: Clock,
	variant: z.string().optional(),
	round: z.number(),
	nbRounds: z.number(),
	nbPlayers: z.number(),
	status: z.enum(['created', 'started', 'finished']),
	rated: z.boolean().optional()
});
export type SwissListItem = z.infer<typeof SwissListItem>;

/** `GET /api/tournament/{id}`; `startsAt` is an ISO string in practice, a number in the spec. */
export const ArenaDetail = z.object({
	id: lichessId,
	fullName: z.string(),
	clock: Clock,
	nbPlayers: z.number().int().nonnegative(),
	minutes: z.number().int().optional(),
	createdBy: z.string().optional(),
	isFinished: z.boolean().optional(),
	secondsToStart: z.number().optional(),
	startsAt: z.union([z.string(), z.number()]).optional(),
	description: z.string().optional(),
	/** First page of the live standing; each player is parsed with `ArenaStandingPlayer`. */
	standing: z.object({ players: z.array(z.unknown()) }).optional()
});
export const ArenaStandingPlayer = z.object({
	name: z.string().min(1),
	rank: z.number().int().positive(),
	rating: z.number().int(),
	score: z.number(),
	title: z.string().optional()
});
export type ArenaStandingPlayer = z.infer<typeof ArenaStandingPlayer>;
export type ArenaDetail = z.infer<typeof ArenaDetail>;

/** `GET /api/swiss/{id}`. */
export const SwissDetail = SwissListItem.pick({
	id: true,
	createdBy: true,
	name: true,
	startsAt: true,
	clock: true,
	round: true,
	nbRounds: true,
	nbPlayers: true,
	status: true
});
export type SwissDetail = z.infer<typeof SwissDetail>;

// Rank, username and score are strict (a line without them is bad); the rest is parsed
// leniently so one odd optional value never makes a finished tournament unreadable.
const lenientInt = z.number().int().nullable().catch(null);
export const ArenaResultLine = z.object({
	rank: z.number().int().positive(),
	score: z.number(),
	username: z.string().min(1),
	rating: lenientInt,
	performance: lenientInt,
	title: z.string().optional().catch(undefined),
	team: z.string().optional().catch(undefined),
	/** Only requested for finished tournaments: one character per game played. */
	sheet: z.object({ scores: z.string() }).optional().catch(undefined)
});
export type ArenaResultLine = z.infer<typeof ArenaResultLine>;

export const SwissResultLine = z.object({
	rank: z.number().int().positive(),
	points: z.number(),
	username: z.string().min(1),
	tieBreak: z.number().nullable().catch(null),
	rating: lenientInt,
	performance: lenientInt,
	title: z.string().optional().catch(undefined),
	absent: z.boolean().optional().catch(undefined)
});
export type SwissResultLine = z.infer<typeof SwissResultLine>;

const GamePlayer = z.object({
	user: z.object({ id: lichessId, name: z.string() }),
	rating: z.number().int(),
	ratingDiff: z.number().int().optional(),
	analysis: z
		.object({
			inaccuracy: z.number().int(),
			mistake: z.number().int(),
			blunder: z.number().int(),
			acpl: z.number(),
			accuracy: z.number().optional()
		})
		.optional()
});

/** One game of a tournament export (`clocks`, `evals` and `accuracy` requested). */
export const GameLine = z.object({
	id: lichessId,
	rated: z.boolean(),
	speed: z.string(),
	perf: z.string(),
	createdAt: epochMs,
	lastMoveAt: epochMs,
	status: z.string(),
	winner: z.enum(['white', 'black']).optional(),
	players: z.object({ white: GamePlayer, black: GamePlayer }),
	clocks: z.array(z.number().int()).optional(),
	analysis: z.array(z.record(z.string(), z.unknown())).optional()
});
export type GameLine = z.infer<typeof GameLine>;

/** `GET /api/user/{u}/rating-history`: points are `[year, month (0-11), day, rating]`. */
export const RatingHistory = z.array(
	z.object({
		name: z.string(),
		points: z.array(z.tuple([z.number(), z.number(), z.number(), z.number()]))
	})
);
export type RatingHistory = z.infer<typeof RatingHistory>;

/** Answer of the arena and swiss creation and update endpoints; only the id matters to us. */
export const CreatedTournament = z.object({ id: lichessId });
export type CreatedTournament = z.infer<typeof CreatedTournament>;
