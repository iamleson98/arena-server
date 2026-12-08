import { z } from 'zod';
import { LichessError } from './errors.ts';
import type { Lane, LaneRequest, Priority } from './lane.ts';
import { consumeNdjson, type NdjsonStats } from './ndjson.ts';
import {
	ArenaDetail,
	ArenaListItem,
	ArenaResultLine,
	CreatedTournament,
	GameLine,
	JoinRequest,
	OkResponse,
	RatingHistory,
	SwissDetail,
	SwissListItem,
	SwissResultLine,
	TeamMemberLine,
	UserProfile
} from './schemas.ts';

export interface CallOptions {
	priority: Priority;
	signal?: AbortSignal;
}

export const USERS_BATCH_SIZE = 300;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const STREAM_IDLE_MS = 60_000;

function id(value: string): string {
	if (!ID_PATTERN.test(value)) throw new LichessError('parse', 'invalid Lichess id');
	return encodeURIComponent(value);
}

function formPost(path: string, form: URLSearchParams): LaneRequest {
	return {
		method: 'POST',
		path,
		body: form,
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		auth: 'organizer'
	};
}

/** Typed Lichess API client. Every call goes through the lane; no player token ever exists here. */
export class LichessClient {
	readonly #lane: Lane;

	constructor(lane: Lane) {
		this.#lane = lane;
	}

	#json<S extends z.ZodType>(
		request: LaneRequest,
		schema: S,
		options: CallOptions
	): Promise<z.infer<S>> {
		return this.#lane.request(
			options.priority,
			request,
			async (response) => {
				let body: unknown;
				try {
					body = await response.json();
				} catch (cause) {
					throw new LichessError('parse', 'response is not JSON', { cause });
				}
				const parsed = schema.safeParse(body);
				if (!parsed.success)
					throw new LichessError('parse', 'response has an unexpected shape');
				return parsed.data;
			},
			options.signal
		);
	}

	#stream<S extends z.ZodType>(
		request: LaneRequest,
		schema: S,
		onItem: (item: z.infer<S>) => void | Promise<void>,
		options: CallOptions & { allowEmpty?: boolean }
	): Promise<NdjsonStats> {
		return this.#lane.request(
			options.priority,
			{ ...request, headers: { Accept: 'application/x-ndjson', ...request.headers } },
			(response, context) =>
				consumeNdjson(response, schema, onItem, {
					signal: context.signal,
					idleMs: STREAM_IDLE_MS,
					allowEmpty: options.allowEmpty
				}),
			options.signal
		);
	}

	async teamMembers(
		teamId: string,
		onItem: (member: TeamMemberLine) => void | Promise<void>,
		options: CallOptions
	): Promise<NdjsonStats> {
		return this.#stream(
			{ path: `/api/team/${id(teamId)}/users`, auth: 'optional' },
			TeamMemberLine,
			onItem,
			options
		);
	}

	/** Pending join requests (organizer token, `team:read`). */
	async teamRequests(teamId: string, options: CallOptions): Promise<JoinRequest[]> {
		const raw = await this.#json(
			{ path: `/api/team/${id(teamId)}/requests`, auth: 'organizer' },
			z.array(z.unknown()),
			options
		);
		return raw.flatMap((item) => {
			const parsed = JoinRequest.safeParse(item);
			return parsed.success ? [parsed.data] : [];
		});
	}

	async acceptRequest(teamId: string, userId: string, options: CallOptions): Promise<boolean> {
		const result = await this.#json(
			{
				method: 'POST',
				path: `/api/team/${id(teamId)}/request/${id(userId)}/accept`,
				auth: 'organizer'
			},
			OkResponse,
			options
		);
		return result.ok;
	}

	async declineRequest(teamId: string, userId: string, options: CallOptions): Promise<boolean> {
		const result = await this.#json(
			{
				method: 'POST',
				path: `/api/team/${id(teamId)}/request/${id(userId)}/decline`,
				auth: 'organizer'
			},
			OkResponse,
			options
		);
		return result.ok;
	}

	async teamArenas(
		teamId: string,
		onItem: (item: ArenaListItem) => void | Promise<void>,
		options: CallOptions & { max?: number; createdBy?: string }
	): Promise<NdjsonStats> {
		return this.#stream(
			{
				path: `/api/team/${id(teamId)}/arena`,
				query: {
					max: options.max ?? 100,
					...(options.createdBy ? { createdBy: id(options.createdBy) } : {})
				}
			},
			ArenaListItem,
			onItem,
			{ ...options, allowEmpty: true }
		);
	}

	async teamSwiss(
		teamId: string,
		onItem: (item: SwissListItem) => void | Promise<void>,
		options: CallOptions & { max?: number; createdBy?: string }
	): Promise<NdjsonStats> {
		return this.#stream(
			{
				path: `/api/team/${id(teamId)}/swiss`,
				query: {
					max: options.max ?? 100,
					...(options.createdBy ? { createdBy: id(options.createdBy) } : {})
				}
			},
			SwissListItem,
			onItem,
			{ ...options, allowEmpty: true }
		);
	}

	async arena(tournamentId: string, options: CallOptions): Promise<ArenaDetail> {
		return this.#json({ path: `/api/tournament/${id(tournamentId)}` }, ArenaDetail, options);
	}

	async swiss(tournamentId: string, options: CallOptions): Promise<SwissDetail> {
		return this.#json({ path: `/api/swiss/${id(tournamentId)}` }, SwissDetail, options);
	}

	async arenaResults(
		tournamentId: string,
		onItem: (line: ArenaResultLine) => void | Promise<void>,
		options: CallOptions & { nb?: number; allowEmpty?: boolean; sheet?: boolean }
	): Promise<NdjsonStats> {
		return this.#stream(
			{
				path: `/api/tournament/${id(tournamentId)}/results`,
				query: {
					...(options.nb === undefined ? {} : { nb: options.nb }),
					...(options.sheet ? { sheet: true } : {})
				}
			},
			ArenaResultLine,
			onItem,
			options
		);
	}

	async swissResults(
		tournamentId: string,
		onItem: (line: SwissResultLine) => void | Promise<void>,
		options: CallOptions & { nb?: number; allowEmpty?: boolean }
	): Promise<NdjsonStats> {
		return this.#stream(
			{
				path: `/api/swiss/${id(tournamentId)}/results`,
				query: options.nb === undefined ? {} : { nb: options.nb }
			},
			SwissResultLine,
			onItem,
			options
		);
	}

	/** Games of a finished tournament (or of one `player`) with clocks, evaluations and accuracy. */
	async tournamentGames(
		kind: 'arena' | 'swiss',
		tournamentId: string,
		onItem: (game: GameLine) => void | Promise<void>,
		options: CallOptions & { player?: string }
	): Promise<NdjsonStats> {
		const path =
			kind === 'arena'
				? `/api/tournament/${id(tournamentId)}/games`
				: `/api/swiss/${id(tournamentId)}/games`;
		return this.#stream(
			{
				path,
				auth: 'optional',
				query: {
					clocks: true,
					evals: true,
					accuracy: true,
					opening: true,
					moves: false,
					...(options.player ? { player: id(options.player) } : {})
				}
			},
			GameLine,
			onItem,
			{ ...options, allowEmpty: true }
		);
	}

	/** `POST /api/users`: up to 300 ids; users that fail validation are counted in `bad`. */
	async users(
		lichessIds: readonly string[],
		options: CallOptions
	): Promise<{ users: UserProfile[]; bad: number }> {
		if (lichessIds.length === 0) return { users: [], bad: 0 };
		if (lichessIds.length > USERS_BATCH_SIZE) {
			throw new LichessError('parse', `at most ${USERS_BATCH_SIZE} ids per call`);
		}
		const raw = await this.#json(
			{
				method: 'POST',
				path: '/api/users',
				body: lichessIds.map(id).join(','),
				headers: { 'Content-Type': 'text/plain' },
				auth: 'optional',
				retries: 2
			},
			z.array(z.unknown()),
			options
		);
		const users: UserProfile[] = [];
		let bad = 0;
		for (const item of raw) {
			const parsed = UserProfile.safeParse(item);
			if (parsed.success) users.push(parsed.data);
			else bad++;
		}
		return { users, bad };
	}

	async ratingHistory(username: string, options: CallOptions): Promise<RatingHistory> {
		return this.#json(
			{ path: `/api/user/${id(username)}/rating-history` },
			RatingHistory,
			options
		);
	}

	/** `POST /api/tournament` (organizer token, `tournament:write`); never retried: the caller reconciles. */
	async createArena(form: URLSearchParams, options: CallOptions): Promise<CreatedTournament> {
		return this.#json(formPost('/api/tournament', form), CreatedTournament, options);
	}

	/** `POST /api/tournament/{id}`: the clock fields stay required, so send the whole form. */
	async updateArena(
		tournamentId: string,
		form: URLSearchParams,
		options: CallOptions
	): Promise<CreatedTournament> {
		return this.#json(
			formPost(`/api/tournament/${id(tournamentId)}`, form),
			CreatedTournament,
			options
		);
	}

	/** `POST /api/swiss/new/{teamId}` (team leader, `tournament:write`). */
	async createSwiss(
		teamId: string,
		form: URLSearchParams,
		options: CallOptions
	): Promise<CreatedTournament> {
		return this.#json(
			formPost(`/api/swiss/new/${id(teamId)}`, form),
			CreatedTournament,
			options
		);
	}

	/** `POST /api/swiss/{id}/edit`: the clock and round fields stay required. */
	async editSwiss(
		tournamentId: string,
		form: URLSearchParams,
		options: CallOptions
	): Promise<CreatedTournament> {
		return this.#json(
			formPost(`/api/swiss/${id(tournamentId)}/edit`, form),
			CreatedTournament,
			options
		);
	}

	async terminateTournament(
		kind: 'arena' | 'swiss',
		tournamentId: string,
		options: CallOptions
	): Promise<boolean> {
		const path =
			kind === 'arena'
				? `/api/tournament/${id(tournamentId)}/terminate`
				: `/api/swiss/${id(tournamentId)}/terminate`;
		const result = await this.#json(
			{ method: 'POST', path, auth: 'organizer' },
			OkResponse,
			options
		);
		return result.ok;
	}

	/** `POST /team/{teamId}/pm-all` (`team:lead`): one private message to every team member. */
	async pmAll(teamId: string, message: string, options: CallOptions): Promise<boolean> {
		const result = await this.#json(
			formPost(`/team/${id(teamId)}/pm-all`, new URLSearchParams({ message })),
			OkResponse,
			options
		);
		return result.ok;
	}

	/** `POST /api/team/{teamId}/kick/{userId}` (`team:lead`). */
	async kickFromTeam(teamId: string, userId: string, options: CallOptions): Promise<boolean> {
		const result = await this.#json(
			{
				method: 'POST',
				path: `/api/team/${id(teamId)}/kick/${id(userId)}`,
				auth: 'organizer'
			},
			OkResponse,
			options
		);
		return result.ok;
	}
}
