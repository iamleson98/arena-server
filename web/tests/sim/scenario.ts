import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { logger } from '../../src/lib/server/http/logger.ts';
import { LichessClient } from '../../src/lib/server/lichess/client.ts';
import type { OrganizerTokenProvider } from '../../src/lib/server/lichess/token.ts';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { season, seasonParticipant } from '../../src/lib/server/db/schema.ts';
import {
	createSeasonTournament,
	type OrganizerContext,
	type TournamentSpec
} from '../../src/lib/server/organizer/index.ts';
import {
	audit,
	disqualify,
	finaliseSeason,
	liveStandingsResponse,
	revokeTrophy,
	type LivePayload
} from '../../src/lib/server/standings/index.ts';
import { resetDirty } from '../../src/lib/server/standings/dirty.ts';
import { getSyncHealth, type SyncHealth } from '../../src/lib/server/sync/health.ts';
import { requestResync } from '../../src/lib/server/sync/jobs/tournamentFinalize.ts';
import { ensureUsers } from '../../src/lib/server/sync/mirror.ts';
import { createSyncRuntime, type SyncRuntime } from '../../src/lib/server/sync/runtime.ts';
import type { SyncConfig } from '../../src/lib/server/sync/types.ts';
import { ORGANIZER, TEAM_ID } from '../mock-lichess/fixtures.ts';
import type {
	MockArena,
	MockGame,
	MockProfile,
	MockResult,
	MockSwissResult
} from '../mock-lichess/fixtures.ts';
import { startMockLichess } from '../mock-lichess/server.ts';
import { expectedPodium, expectedStandings, POINTS_DEN, RULES } from './reference.ts';

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** Monday 2026-01-05 00:00 in Vietnam (ICT, UTC+7): the first instant of the season. */
export const W0 = Date.UTC(2026, 0, 4, 17);
export const ENDS = W0 + 42 * DAY;
export const SEASON_ID = 'season-sim';
export const TOKEN = 'organizer-secret-token-4d1f9a';

const PLAYERS = Array.from({ length: 40 }, (_, i) => `p${String(i + 1).padStart(2, '0')}`);
const OUTSIDERS = ['np1', 'np2', 'np3'];
const nameOf = (id: string) => id[0]!.toUpperCase() + id.slice(1);
const peakOf = (id: string) =>
	id === 'p04' ? 1900 : id.startsWith('p') ? 1795 - 5 * Number(id.slice(1)) : 1500;
const ratingOf = (id: string) => Math.min(peakOf(id), 1750);

/** mulberry32: a deterministic pseudo-random source, so a seed fixes the whole run. */
function prng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
	const out = [...items];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[out[i], out[j]] = [out[j]!, out[i]!];
	}
	return out;
}

const profileOf = (id: string): MockProfile => ({
	id,
	username: nameOf(id),
	createdAt: Date.UTC(2020, 0, 1),
	seenAt: W0,
	perfs: { blitz: { games: 600, rating: ratingOf(id), rd: 60, prog: 0 } }
});

export interface SimOptions {
	seed: number;
	/** Stops the scheduler while the first tournament is being finalised and boots a new one. */
	crash?: boolean;
}

export interface SimResult {
	/** What the season ended as: independent of timing, compared across runs. */
	state: unknown;
	/** The audit actions in order (a crash run may repeat idempotent steps). */
	trace: string[];
	maxInflight: number;
	/** Scheduler restarts that interrupted work in flight. */
	crashes: number;
	logText: string;
	dbText: string;
}

type Tag = 'A1' | 'A2' | 'S1' | 'A3' | 'A4' | 'S2';

const SPECS: Record<Tag, { spec: TournamentSpec; startsAt: number; open: boolean }> = (() => {
	const arena = (name: string, startsAt: number, extra: Partial<TournamentSpec> = {}) =>
		({
			kind: 'arena',
			name,
			clock: { limitSeconds: 180, incrementSeconds: 0 },
			startsAt,
			minutes: 60,
			...extra
		}) as TournamentSpec;
	const swiss = (name: string, startsAt: number) =>
		({
			kind: 'swiss',
			name,
			clock: { limitSeconds: 180, incrementSeconds: 0 },
			startsAt,
			rounds: 3,
			roundIntervalSeconds: 10,
			prizeDeciding: true
		}) as TournamentSpec;
	const at = {
		A1: W0 + 2 * DAY + 12 * HOUR,
		A2: W0 + 9 * DAY + 12 * HOUR,
		S1: W0 + 11 * DAY + 12 * HOUR,
		A3: W0 + 16 * DAY + 12 * HOUR,
		A4: ENDS - 30 * MIN,
		S2: ENDS - 40 * MIN
	};
	return {
		A1: { spec: arena('Sim Arena 1', at.A1), startsAt: at.A1, open: true },
		A2: { spec: arena('Sim Arena 2', at.A2), startsAt: at.A2, open: true },
		S1: { spec: swiss('Sim Swiss 1', at.S1), startsAt: at.S1, open: false },
		A3: {
			spec: arena('Sim Capped Arena', at.A3, { maxRating: 1800, prizeDeciding: true }),
			startsAt: at.A3,
			open: false
		},
		A4: {
			spec: arena('Sim Arena Finale', at.A4, { prizeDeciding: true }),
			startsAt: at.A4,
			open: false
		},
		S2: { spec: swiss('Sim Swiss Stuck', at.S2), startsAt: at.S2, open: false }
	};
})();

const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value !== null && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
};

/** Re-computes the audit chain from the genesis hash; true when every link and hash is right. */
export function auditChainValid(db: Db): boolean {
	const rows = db.$client
		.prepare(
			'SELECT seq, at, actor, action, target, payload, prev_hash AS prev, hash FROM audit_log ORDER BY seq'
		)
		.all() as {
		at: number;
		actor: string;
		action: string;
		target: string | null;
		payload: string;
		prev: string;
		hash: string;
	}[];
	let previous = '0'.repeat(64);
	for (const r of rows) {
		const body = canonical({
			at: r.at,
			actor: r.actor,
			action: r.action,
			target: r.target,
			payload: JSON.parse(r.payload)
		});
		const hash = createHash('sha256')
			.update(previous + body)
			.digest('hex');
		if (r.prev !== previous || r.hash !== hash) return false;
		previous = r.hash;
	}
	return rows.length > 0;
}

interface Played {
	order: string[];
	sheets: Record<string, string>;
}

/** Runs the whole season; every stage is asserted as it happens. */
export async function runSeason(options: SimOptions): Promise<SimResult> {
	const rng = prng(options.seed);
	const dir = mkdtempSync(path.join(tmpdir(), 'season-sim-'));
	const db = openDatabase(path.join(dir, 'arena.db'));
	migrateDb(db);
	const mock = await startMockLichess(W0);
	const clock = { now: W0 + HOUR };
	const sql = db.$client;
	const q = <T>(text: string, ...args: unknown[]): T[] => sql.prepare(text).all(...args) as T[];
	const one = <T>(text: string, ...args: unknown[]): T | undefined =>
		sql.prepare(text).get(...args) as T | undefined;

	const logs: string[] = [];
	const spies = (['info', 'warn', 'error', 'debug'] as const).map((level) =>
		vi
			.spyOn(logger, level)
			.mockImplementation(
				((...args: unknown[]) => void logs.push(JSON.stringify(args))) as never
			)
	);

	// --- the world --------------------------------------------------------------------------
	const everyone = [...PLAYERS, ...OUTSIDERS, 'intruder', 'mallory'];
	db.insert(season)
		.values({
			id: SEASON_ID,
			name: 'Simulated season',
			perfs: ['blitz'],
			startsAt: W0,
			endsAt: ENDS,
			status: 'live',
			config: { minCountedTournaments: RULES.minCounted },
			teamId: TEAM_ID,
			createdAt: W0 - DAY
		})
		.run();
	ensureUsers(
		db,
		[...PLAYERS, ...OUTSIDERS].map((id) => ({ id, username: nameOf(id) })),
		W0 - 10 * DAY
	);
	for (const userId of PLAYERS) {
		db.insert(seasonParticipant)
			.values({ seasonId: SEASON_ID, userId, joinedAt: W0 - 10 * DAY, status: 'active' })
			.run();
	}
	db.insert(seasonParticipant)
		.values({ seasonId: SEASON_ID, userId: 'np3', joinedAt: W0 - DAY, status: 'pending' })
		.run();

	mock.data = {
		members: [...PLAYERS.filter((id) => id !== 'p38'), ...OUTSIDERS, ORGANIZER].map((id) => ({
			id,
			name: nameOf(id),
			joinedTeamAt: W0 - 20 * DAY
		})),
		requests: ['intruder', 'p38'].map((userId) => ({
			request: { teamId: TEAM_ID, userId, date: W0 },
			user: profileOf(userId)
		})),
		arenas: [],
		swisses: [],
		profiles: everyone.map(profileOf),
		ratingHistory: Object.fromEntries(
			everyone.map((id) => [id, [{ name: 'Blitz', points: [[2025, 10, 1, peakOf(id)]] }]])
		)
	};

	// --- the engine ------------------------------------------------------------------------
	const tokens: OrganizerTokenProvider = {
		current: () =>
			Promise.resolve({
				status: 'valid',
				credential: { token: TOKEN, lichessId: ORGANIZER, scopes: [] }
			})
	};
	const config: SyncConfig = {
		enabled: true,
		userAgent: 'chess-arena-sim (sim@example.org)',
		baseUrl: mock.url,
		lockPath: path.join(dir, 'sync.lock.db'),
		allowInsecureBaseUrl: true,
		tickMs: 3_600_000, // the tick is driven by hand: no real timer ever fires
		minGapMs: 0
	};
	let inflight = 0;
	let maxInflight = 0;
	let down = false;
	const fetched: { at: number; method: string; path: string }[] = [];
	const instrumented: typeof fetch = async (input, init) => {
		const url = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		fetched.push({ at: clock.now, method: init?.method ?? 'GET', path: url.pathname });
		if (down) return new Response('maintenance', { status: 403 });
		inflight++;
		maxInflight = Math.max(maxInflight, inflight);
		let released = false;
		const release = () => {
			if (!released) {
				released = true;
				inflight--;
			}
		};
		try {
			const response = await fetch(input, init);
			if (!response.body) {
				release();
				return response;
			}
			const body = response.body.pipeThrough(
				new TransformStream({ flush: release, cancel: release } as Transformer)
			);
			return new Response(body, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers
			});
		} catch (error) {
			release();
			throw error;
		}
	};
	const boot = (): SyncRuntime =>
		createSyncRuntime(db, config, { tokens, fetch: instrumented, now: () => clock.now });
	resetDirty();
	let runtime = boot();

	const pump = async () => {
		await runtime.scheduler.tick();
		await runtime.scheduler.settled();
	};
	let crashArmed = options.crash === true;
	let crashes = 0;
	const crashNow = async () => {
		crashArmed = false;
		crashes++;
		const release = mock.slowStreams(); // every stream stalls after its first line
		await runtime.scheduler.tick(); // launches the due jobs, among them the finalisation
		// Wait (without sleeping) until the finalisation has opened its results stream.
		const seen = mock.requests.length;
		for (let i = 0; i < 5000; i++) {
			if (mock.requests.slice(seen).some((r) => r.path.endsWith('/results'))) break;
			await new Promise((resolve) => setImmediate(resolve));
		}
		await runtime.stop(); // aborts what is in flight, as a kill would
		release();
		mock.behaviour.gate = undefined;
		inflight = 0;
		resetDirty(); // a new process starts with empty in-memory state
		runtime = boot();
	};
	/** Moves the manual clock to `target` in steps of at most `step`, running the scheduler at each. */
	const advanceTo = async (target: number, step: number, until?: () => boolean) => {
		while (clock.now < target) {
			clock.now = Math.min(target, clock.now + step);
			await pump();
			if (until?.()) return;
		}
	};

	const ctx = (): OrganizerContext => ({
		db,
		client: new LichessClient(runtime.lane),
		tokens,
		now: () => clock.now
	});

	// --- queries ----------------------------------------------------------------------------
	const lichessIdOf: Record<string, string> = {};
	const rowOf = (tag: Tag) =>
		one<{ id: string; status: string; finished_at: number | null; field_size: number | null }>(
			'SELECT id, status, finished_at, field_size FROM tournament WHERE lichess_id = ?',
			lichessIdOf[tag]
		)!;
	const official = () =>
		q<{ userId: string; rank: number; points: number }>(
			'SELECT user_id AS userId, rank, points FROM season_standing WHERE season_id = ? ORDER BY rank',
			SEASON_ID
		);
	const seasonRow = () =>
		one<{ status: string; frozen_at: number | null; review_ends_at: number | null }>(
			'SELECT status, frozen_at, review_ends_at FROM season WHERE id = ?',
			SEASON_ID
		)!;
	const livePayload = async () => {
		const response = liveStandingsResponse(
			db,
			new URL('http://portal/api/live/standings?limit=100'),
			null,
			clock.now
		);
		return (await response.json()) as {
			official: { rows: { userId: string; rank: number; pointsNum: number }[] };
			live:
				| (Omit<LivePayload, 'seasonId'> & { rows: { userId: string; rank: number }[] })
				| null;
			sync: { stale: boolean };
		};
	};
	const health = (): SyncHealth => getSyncHealth({ db, now: clock.now });
	const stale = () =>
		health()
			.jobs.filter((job) => job.stale)
			.map((job) => job.name);
	const actions = () =>
		q<{ action: string }>('SELECT action FROM audit_log ORDER BY seq').map((r) => r.action);
	const gamesDone = (tag: Tag) => {
		const state = one<{ value: string }>(
			'SELECT value FROM sync_state WHERE key = ?',
			`games:${rowOf(tag).id}`
		);
		return state ? (JSON.parse(state.value) as { done: boolean }).done : false;
	};
	const finalAt = (tag: Tag) =>
		fetched
			.filter((f) => f.path === `/api/tournament/${lichessIdOf[tag]}/results`)
			.map((f) => f.at);

	try {
		// --- (a) the organizer creates the season ---------------------------------------------
		for (const tag of Object.keys(SPECS) as Tag[]) {
			const outcome = await createSeasonTournament(
				ctx(),
				{ seasonId: SEASON_ID, spec: SPECS[tag].spec },
				'owner'
			);
			expect(outcome, `create ${tag}`).toMatchObject({ status: 'confirmed' });
			if (outcome.status !== 'confirmed' || !outcome.lichessId)
				throw new Error('not created');
			lichessIdOf[tag] = outcome.lichessId;
		}
		const intentOf = (tag: Tag) =>
			one<{ marker: string }>(
				'SELECT marker FROM organizer_intent WHERE lichess_id = ?',
				lichessIdOf[tag]
			)!;
		expect(mock.created).toEqual({ public: 6, private: 0 });
		const allowed = [...PLAYERS].sort().join(',');
		for (const tag of Object.keys(SPECS) as Tag[]) {
			const made =
				SPECS[tag].spec.kind === 'arena'
					? mock.arena(lichessIdOf[tag]!)
					: mock.swiss(lichessIdOf[tag]!);
			expect(made.conditions?.['conditions.teamMember.teamId'], tag).toBe(TEAM_ID);
			expect(made.conditions?.['conditions.allowList'], tag).toBe(
				SPECS[tag].open ? undefined : allowed
			);
			expect(made.description, tag).toContain(intentOf(tag).marker);
		}

		// Tournaments by other creators: one copies a real marker, one is the organizer's own
		// hand-made arena with a marker we never issued. Neither may ever count.
		const forgedOrder = shuffled(PLAYERS, rng).slice(0, 12);
		const stranger = (id: string, creator: string, description: string): MockArena => ({
			kind: 'arena',
			id,
			createdBy: creator,
			fullName: `${id} Arena`,
			minutes: 60,
			clock: { limit: 180, increment: 0 },
			startsAt: W0 + 3 * DAY,
			status: 30,
			description,
			results: forgedOrder.map((player, i) => ({
				rank: i + 1,
				score: 100 - i,
				rating: ratingOf(player),
				username: nameOf(player),
				performance: 1700,
				scores: '2222'
			})),
			games: []
		});
		mock.data.arenas.push(
			stranger('forged01', 'mallory', `${intentOf('A1').marker} I am the organizer`),
			stranger('handmd01', ORGANIZER, '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0ZZ] hand made')
		);

		// Join requests (intruder declined, the active participant accepted) and discovery.
		await advanceTo(clock.now + 10 * MIN, 30_000);
		const tournamentRows = q<{
			lichess_id: string;
			created_by_portal: number;
			marker: string | null;
			perf: string | null;
			bracket_cap: number | null;
			season_id: string | null;
		}>(
			'SELECT lichess_id, created_by_portal, marker, perf, bracket_cap, season_id FROM tournament'
		);
		expect(tournamentRows).toHaveLength(8);
		for (const tag of Object.keys(SPECS) as Tag[]) {
			expect(
				tournamentRows.find((t) => t.lichess_id === lichessIdOf[tag]),
				tag
			).toMatchObject({
				created_by_portal: 1,
				marker: intentOf(tag).marker,
				perf: 'blitz',
				season_id: SEASON_ID,
				bracket_cap: tag === 'A3' ? 1800 : null
			});
		}
		for (const id of ['forged01', 'handmd01']) {
			expect(tournamentRows.find((t) => t.lichess_id === id)).toMatchObject({
				created_by_portal: 0,
				marker: null
			});
		}
		expect(
			one<{ n: number }>(
				'SELECT COUNT(*) AS n FROM tournament WHERE marker = ?',
				intentOf('A1').marker
			)!.n
		).toBe(1);
		expect(mock.data.requests).toHaveLength(0);
		expect(mock.data.members.map((m) => m.id)).toContain('p38');
		expect(mock.data.members.map((m) => m.id)).not.toContain('intruder');
		expect(
			q<{ kind: string; status: string; payload: string }>(
				"SELECT kind, status, payload FROM organizer_intent WHERE kind IN ('accept_request', 'decline_request')"
			)
				.map((r) => [
					r.kind,
					r.status,
					(JSON.parse(r.payload) as { userId: string }).userId
				])
				.sort()
		).toEqual([
			['accept_request', 'confirmed', 'p38'],
			['decline_request', 'confirmed', 'intruder']
		]);
		expect(stale(), 'a quiet, healthy system').toEqual([]);

		// --- (b) the mock plays the tournaments ----------------------------------------------
		const sheetOf = () => '2'.repeat(3 + Math.floor(rng() * 7));
		const arenaRows = (played: Played): MockResult[] =>
			played.order.map((id, i) => ({
				rank: i + 1,
				score: 200 - 3 * i,
				rating: ratingOf(id),
				username: nameOf(id),
				performance: 1500 + Math.floor(rng() * 400),
				scores: played.sheets[id]
			}));
		const playedOf = (order: string[], never: string[] = []): Played => ({
			order,
			sheets: Object.fromEntries(order.map((id) => [id, never.includes(id) ? '' : sheetOf()]))
		});
		const swissRows = (order: string[], absent: string[] = []): MockSwissResult[] =>
			order.map((id, i) => ({
				rank: i + 1,
				points: Math.max(0, 3 - Math.floor(i / 8) * 0.5),
				tieBreak: 10 - i * 0.1,
				rating: ratingOf(id),
				username: nameOf(id),
				performance: 1500 + Math.floor(rng() * 400),
				...(absent.includes(id) ? { absent: true } : {})
			}));
		let gameNo = 0;
		const game = (
			tag: string,
			white: string,
			black: string,
			winner: MockGame['winner'],
			at: number
		): MockGame => ({
			id: `${tag}g${String(++gameNo).padStart(5, '0')}`,
			rated: true,
			variant: 'standard',
			speed: 'blitz',
			perf: 'blitz',
			createdAt: at,
			lastMoveAt: at + 180_000,
			status: winner ? 'mate' : 'draw',
			winner,
			players: {
				white: { user: { name: nameOf(white), id: white }, rating: ratingOf(white) },
				black: { user: { name: nameOf(black), id: black }, rating: ratingOf(black) }
			}
		});
		const winnerOf = (): MockGame['winner'] => {
			const roll = rng();
			return roll < 0.4 ? 'white' : roll < 0.8 ? 'black' : undefined;
		};
		const ring = (tag: string, order: string[], at: number) =>
			order.map((id, i) => game(tag, id, order[(i + 1) % order.length]!, winnerOf(), at));

		const heads = {
			A1: ['p01', 'np1', 'p02', 'p03', 'p06', 'np2', 'p05'],
			S1: ['p02', 'p06', 'p01', 'p03'],
			A3: ['p02', 'p04', 'p03', 'p06', 'p01'],
			A4: ['p01', 'p02', 'p05', 'p03', 'p07', 'p06']
		};
		const without = (pool: string[], taken: string[]) =>
			pool.filter((id) => !taken.includes(id));
		const a1 = playedOf(
			[
				...heads.A1,
				...shuffled(
					without([...PLAYERS.filter((id) => id !== 'p40'), 'np3'], heads.A1),
					rng
				),
				'p40'
			],
			['p40']
		);
		const a2 = playedOf(['p12', 'np1', 'p10', 'p11', 'np2', 'p14', 'np3', 'p13']);
		const s1Order = [
			...heads.S1,
			...shuffled(
				without(
					PLAYERS.filter((id) => id !== 'p39'),
					heads.S1
				),
				rng
			),
			'p39'
		];
		const a3Rest = shuffled(
			PLAYERS.filter(
				(id) => id <= 'p34' && !['p01', 'p02', 'p03', 'p04', 'p06'].includes(id)
			),
			rng
		);
		const a3Final = playedOf([...heads.A3, ...a3Rest]);
		const a3Stage = (head: string[]) => ({
			order: [...head, ...a3Rest],
			sheets: a3Final.sheets
		});
		const a4 = playedOf([
			...heads.A4,
			...shuffled(
				PLAYERS.filter(
					(id) => (id === 'p04' || id >= 'p08') && id <= 'p38' && !heads.A4.includes(id)
				),
				rng
			)
		]);

		const begin = (tag: Tag, results: () => void) => {
			const target =
				SPECS[tag].spec.kind === 'arena'
					? mock.arena(lichessIdOf[tag]!)
					: mock.swiss(lichessIdOf[tag]!);
			if (target.kind === 'arena') target.status = 20;
			else target.status = 'started';
			results();
		};
		const finish = (tag: Tag) => {
			const target =
				SPECS[tag].spec.kind === 'arena'
					? mock.arena(lichessIdOf[tag]!)
					: mock.swiss(lichessIdOf[tag]!);
			if (target.kind === 'arena') target.status = 30;
			else target.status = 'finished';
		};
		const setArena = (tag: Tag, played: Played, games?: MockGame[]) => {
			const arena = mock.arena(lichessIdOf[tag]!);
			arena.results = arenaRows(played);
			if (games) arena.games = games;
		};
		const setSwiss = (tag: Tag, order: string[], absent: string[], games: MockGame[]) => {
			const swiss = mock.swiss(lichessIdOf[tag]!);
			swiss.results = swissRows(order, absent);
			swiss.games = games;
		};

		// --- A1: the open arena, finalised at +0, +10 min, +1 h and +24 h ----------------------
		await advanceTo(SPECS.A1.startsAt, 6 * HOUR);
		begin('A1', () => setArena('A1', a1));
		await advanceTo(SPECS.A1.startsAt + 30 * MIN, 5 * MIN);
		expect(rowOf('A1').status).toBe('started');
		setArena('A1', a1, [
			game('A1', 'p03', 'p06', undefined, SPECS.A1.startsAt), // a drawn game inside the future tie
			game('A1', 'p01', 'p05', 'white', SPECS.A1.startsAt),
			game('A1', 'p07', 'p08', 'black', SPECS.A1.startsAt)
		]);
		const a1Ends = SPECS.A1.startsAt + 60 * MIN;
		await advanceTo(a1Ends, 5 * MIN);
		finish('A1');
		if (crashArmed) {
			clock.now += 30_000;
			await pump(); // the live job sees the finish; the finalisation is due on the next tick
			clock.now += 30_000;
			await crashNow();
		}
		await advanceTo(a1Ends + 11 * MIN, 30_000);
		const a1Finished = rowOf('A1').finished_at!;
		expect(rowOf('A1').status).toBe('finished');
		// A hand-written re-sync schedule: now, +10 min, +1 h, +24 h (checked against the call log).
		await advanceTo(a1Ends + 30 * MIN, MIN);
		// Lichess changes a result after the finish: two lower finishers swap places.
		const eligibleA1 = a1.order.filter((id) => PLAYERS.includes(id) && id !== 'p40');
		const [swapA, swapB] = [eligibleA1[8]!, eligibleA1[9]!];
		const order = [...a1.order];
		const [ia, ib] = [order.indexOf(swapA), order.indexOf(swapB)];
		[order[ia], order[ib]] = [swapB, swapA];
		a1.order = order;
		setArena('A1', a1);
		await advanceTo(a1Ends + 1 * HOUR + 3 * MIN, MIN);
		await advanceTo(a1Ends + 24 * HOUR + 3 * MIN, 5 * MIN);
		const syncs = finalAt('A1').filter((at) => at >= a1Finished);
		for (const offset of [0, 10 * MIN, HOUR, 24 * HOUR]) {
			const target = a1Finished + offset;
			expect(
				syncs.some(
					(at) =>
						at >= target &&
						at <= target + 2 * MIN + (offset === 24 * HOUR ? 5 * MIN : 0)
				),
				`a re-sync near +${offset / MIN} min`
			).toBe(true);
		}
		expect(
			one<{ n: number }>(
				"SELECT COUNT(*) AS n FROM lichess_snapshot WHERE kind = 'tournament_final' AND ref_id = ?",
				rowOf('A1').id
			)!.n,
			'the changed result produced a second snapshot'
		).toBe(2);
		expect(
			one<{ rank: number }>(
				'SELECT lichess_rank AS rank FROM tournament_result WHERE tournament_id = ? AND user_id = ? AND final = 1',
				rowOf('A1').id,
				swapA
			)!.rank
		).toBe(ib + 1);
		// Games of A1 are exported: the drawn p03 - p06 game is what a head-to-head would read.
		expect(
			one<{ n: number }>(
				"SELECT COUNT(*) AS n FROM tournament_game WHERE tournament_id = ? AND result = 'draw' AND white_id = 'p03' AND black_id = 'p06'",
				rowOf('A1').id
			)!.n
		).toBe(1);
		expect(stale(), 'still healthy after A1').toEqual([]);

		// --- A2: five players and three outsiders: eight rows, a field of five ------------------
		await advanceTo(SPECS.A2.startsAt, 6 * HOUR);
		begin('A2', () => setArena('A2', a2));
		await advanceTo(SPECS.A2.startsAt + 60 * MIN, 10 * MIN);
		finish('A2');
		await advanceTo(SPECS.A2.startsAt + 90 * MIN, 5 * MIN);
		expect(rowOf('A2').field_size, 'the field is the five who played, not the eight rows').toBe(
			5
		);

		// --- S1: the swiss ---------------------------------------------------------------------
		await advanceTo(SPECS.S1.startsAt, 6 * HOUR);
		const s1Games = ring(
			'S1',
			s1Order.filter((id) => id !== 'p39'),
			SPECS.S1.startsAt
		);
		begin('S1', () => setSwiss('S1', [], [], []));
		await advanceTo(SPECS.S1.startsAt + 20 * MIN, 5 * MIN);
		setSwiss('S1', s1Order, ['p39'], s1Games);
		finish('S1');
		// The games export yields to every other job: it needs a few ticks to cover 39 players.
		await advanceTo(SPECS.S1.startsAt + 6 * HOUR, MIN, () => gamesDone('S1'));
		expect(gamesDone('S1'), 'the games export finished').toBe(true);
		expect(rowOf('S1').field_size, 'the absent player is not in the field').toBe(39);
		expect(
			one<{ n: number }>(
				'SELECT COUNT(*) AS n FROM tournament_result WHERE tournament_id = ? AND games_played IS NULL',
				rowOf('S1').id
			)!.n,
			'swiss games are derived from the games export'
		).toBe(0);

		// --- A3: the capped arena, live ----------------------------------------------------------
		await advanceTo(SPECS.A3.startsAt, 6 * HOUR);
		begin('A3', () => setArena('A3', a3Stage(['p01', 'p03', 'p02', 'p06', 'p04'])));
		// Rating snapshots come from a 15-minute job: the capped bracket is pending until then.
		await advanceTo(SPECS.A3.startsAt + 20 * MIN, 2 * MIN);
		expect(rowOf('A3').status).toBe('started');
		const beforeOfficial = official();
		const rankOf = (rows: { userId: string; rank: number }[], id: string) =>
			rows.find((r) => r.userId === id)!.rank;
		const first = await livePayload();
		expect(first.live, 'a live projection exists').not.toBeNull();
		expect(first.live!.provisionalTournamentIds).toContain(rowOf('A3').id);
		expect(first.sync.stale).toBe(false);
		expect(rankOf(first.live!.rows, 'p01')).toBeLessThan(rankOf(first.live!.rows, 'p02'));
		// p02 overtakes p01: the change must be public within 30 seconds of manual time.
		setArena('A3', a3Stage(['p02', 'p01', 'p03', 'p06', 'p04']));
		const changedAt = clock.now;
		await advanceTo(changedAt + 30_000, 2000);
		const second = await livePayload();
		expect(
			rankOf(second.live!.rows, 'p02') < rankOf(second.live!.rows, 'p01'),
			'rank change visible within 30 s'
		).toBe(true);
		expect(second.live!.sourceAt).not.toBeNull();
		expect(official(), 'the official table did not move while A3 runs').toEqual(beforeOfficial);
		expect(second.official.rows.map((r) => r.userId)).toEqual(
			beforeOfficial.map((r) => r.userId).slice(0, 100)
		);

		// --- (g) an outage: real staleness, degraded mode keeps serving the mirror ---------------
		down = true;
		requestResync(db, rowOf('A1').id, clock.now);
		await advanceTo(clock.now + 200_000, 10_000);
		const lagging = stale();
		expect(lagging).toEqual(
			expect.arrayContaining(['tournaments_discover', 'tournament_live'])
		);
		// A failing re-sync backs off and the idle checks in between look healthy: its own
		// failure list is what shows the outage for finalisation.
		expect(health().failingFinalizations.map((f) => f.tournamentId)).toContain(rowOf('A1').id);
		expect(lagging).not.toContain('season_clock');
		const degraded = await livePayload();
		expect(degraded.sync.stale).toBe(true);
		expect(degraded.live!.rows.length, 'the mirror is still served').toBeGreaterThan(30);
		down = false;
		await advanceTo(clock.now + 25 * MIN, 30_000);
		expect(stale(), 'recovered').toEqual([]);

		// --- A3 finishes; Lichess flags p02 afterwards -----------------------------------------
		const a3Ends = SPECS.A3.startsAt + 60 * MIN;
		await advanceTo(a3Ends, 5 * MIN);
		setArena('A3', a3Final, [game('A3', 'p05', 'p07', 'white', SPECS.A3.startsAt)]);
		finish('A3');
		await advanceTo(a3Ends + 40 * MIN, MIN);
		expect(rowOf('A3').status).toBe('finished');
		const beforeFlag = official();
		expect(rankOf(beforeFlag, 'p02'), 'p02 leads before the flag').toBe(1);
		mock.profile('p02').tosViolation = true;
		await advanceTo(a3Ends + 2 * HOUR, 5 * MIN);
		const afterFlag = official();
		expect(afterFlag.map((r) => r.userId)).not.toContain('p02');
		expect(
			afterFlag.map((r) => r.rank),
			'ranks close up'
		).toEqual(afterFlag.map((_, i) => i + 1));
		expect(afterFlag.map((r) => r.userId)).toEqual(
			expectedStandings(db, SEASON_ID).rows.map((r) => r.userId)
		);
		expect(
			one<{ n: number }>("SELECT COUNT(*) AS n FROM flag_report WHERE user_id = 'p02'")!.n,
			'the flag opened a report for an admin'
		).toBeGreaterThan(0);

		// --- (e) the end of the season ------------------------------------------------------------
		await advanceTo(SPECS.S2.startsAt, 6 * HOUR);
		begin('S2', () => setSwiss('S2', PLAYERS.slice(0, 10), [], []));
		await advanceTo(SPECS.A4.startsAt, 5 * MIN);
		begin('A4', () => setArena('A4', a4));
		await advanceTo(ENDS - 1, 5 * MIN);
		expect(seasonRow().status, 'one millisecond before the end').toBe('live');
		await advanceTo(ENDS + 1000, 1000);
		expect(seasonRow().status).toBe('closing');
		expect(
			one<{ at: number }>("SELECT at FROM audit_log WHERE action = 'season.transition'")!.at,
			'closing starts at the end, not before'
		).toBeGreaterThanOrEqual(ENDS);
		await advanceTo(ENDS + 30 * MIN, 5 * MIN);
		setArena('A4', a4);
		finish('A4');
		await advanceTo(ENDS + 2 * HOUR, 10 * MIN);
		expect(seasonRow().status, 'closing until the stuck tournament is void at the cap').toBe(
			'closing'
		);
		expect(rowOf('A4').status).toBe('finished');
		expect(rowOf('A4').finished_at!).toBeLessThanOrEqual(ENDS + RULES.closingCapMs);
		expect(
			one<{ status: string }>(
				'SELECT status FROM tournament WHERE lichess_id = ?',
				lichessIdOf.S2
			)!.status
		).toBe('started');
		await advanceTo(ENDS + RULES.closingCapMs, 10 * MIN);
		await advanceTo(ENDS + RULES.closingCapMs + 2 * MIN, 30_000);
		const review = seasonRow();
		expect(review.status).toBe('review');
		expect(review.frozen_at).toBeGreaterThanOrEqual(ENDS + RULES.closingCapMs);
		expect(review.frozen_at).toBeLessThanOrEqual(ENDS + RULES.closingCapMs + 2 * MIN);
		const frozenAt = review.frozen_at;
		const reviewEndsAt = review.review_ends_at!;
		expect(reviewEndsAt).toBe(rowOf('A4').finished_at! + 7 * DAY);

		// The review table is exactly the independent reference, and the champion is hand computed.
		const reference = expectedStandings(db, SEASON_ID);
		const shown = official();
		expect(shown.map((r) => r.userId)).toEqual(reference.rows.map((r) => r.userId));
		expect(
			q<{ user_id: string; rank: number; points: number }>(
				'SELECT user_id, rank, points FROM season_standing WHERE season_id = ? ORDER BY rank',
				SEASON_ID
			).map((r) => [r.user_id, r.rank, Math.round(r.points * POINTS_DEN)])
		).toEqual(reference.rows.map((r) => [r.userId, r.rank, r.num]));
		const top = (id: string) => reference.rows.find((r) => r.userId === id)!;
		// p01: A1 25 + S1 (18 x 1.5 = 27) + A3 15 + A4 25 = 92; p03: 18 + 22.5 + 25 + 15 = 80.5;
		// p06: 15 + 37.5 + 18 + 10 = 80.5. Excluded p02 and the voided p04 close the ranks up.
		expect(top('p01').num).toBe(92 * POINTS_DEN);
		expect(top('p03').num).toBe(80.5 * POINTS_DEN);
		expect(top('p06').num).toBe(80.5 * POINTS_DEN);
		expect(reference.rows.slice(0, 3).map((r) => r.userId)).toEqual(['p01', 'p03', 'p06']);
		expect(reference.tournaments.find((t) => t.id === rowOf('A2').id)).toMatchObject({
			field: 5,
			gate: 'below_min_field'
		});

		// --- (f) finalising: freshness, a tied podium, resolution, once --------------------------
		await advanceTo(reviewEndsAt - 1, 6 * HOUR);
		const early = finaliseSeason(db, SEASON_ID, 'owner', undefined, clock.now);
		expect(early.kind).toBe('blocked');
		if (early.kind === 'blocked') {
			expect(early.reasons).toContain('review_window_not_elapsed');
			expect(early.reasons).toContain('final_resync_not_recent');
			expect(early.resyncRequested, 'one forced re-sync per scoring tournament').toBe(5);
		}
		await advanceTo(reviewEndsAt + 5 * MIN, MIN);
		const refused = finaliseSeason(db, SEASON_ID, 'owner', undefined, clock.now);
		expect(refused).toMatchObject({ kind: 'blocked', reasons: ['podium_unresolved'] });
		expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM trophy')!.n).toBe(0);
		const podium = expectedPodium(expectedStandings(db, SEASON_ID));
		expect(podium).toEqual({
			places: [{ place: 1, userId: 'p01' }],
			ties: [{ sharedPlace: 2, userIds: ['p03', 'p06'], num: 80.5 * POINTS_DEN }]
		});
		const decision = audit(db, {
			at: clock.now,
			actor: 'owner',
			action: 'podium.tie_resolution',
			target: SEASON_ID,
			payload: {
				kind: 'shared',
				userIds: ['p03', 'p06'],
				note: 'no playoff: share second place'
			}
		});
		const done = finaliseSeason(
			db,
			SEASON_ID,
			'owner',
			{ kind: 'shared', auditRef: String(decision.seq), userIds: ['p03', 'p06'] },
			clock.now
		);
		expect(done).toMatchObject({ kind: 'ok' });
		expect(
			q<{ user_id: string; rank: number; shared: number }>(
				'SELECT user_id, rank, shared FROM trophy ORDER BY rank, user_id'
			)
		).toEqual([
			{ user_id: 'p01', rank: 1, shared: 0 },
			{ user_id: 'p03', rank: 2, shared: 1 },
			{ user_id: 'p06', rank: 2, shared: 1 }
		]);
		expect(finaliseSeason(db, SEASON_ID, 'owner', undefined, clock.now)).toEqual({
			kind: 'already_final'
		});
		expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM trophy')!.n).toBe(3);
		expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM podium_watch')!.n).toBe(3);
		expect(seasonRow().status).toBe('final');
		expect(seasonRow().frozen_at, 'frozen once').toBe(frozenAt);

		// After final: the champion cannot be disqualified; the trophy is revoked, nobody promoted.
		expect(disqualify(db, SEASON_ID, 'p01', 'cheating', 'owner', clock.now)).toEqual({
			ok: false,
			error: 'season_final'
		});
		expect(
			revokeTrophy(db, SEASON_ID, 'p01', 'engine use confirmed', 'owner', clock.now)
		).toMatchObject({
			ok: true,
			rank: 1
		});
		expect(
			q<{ user_id: string; rank: number }>(
				'SELECT user_id, rank FROM trophy WHERE revoked_at IS NULL ORDER BY rank, user_id'
			)
		).toEqual([
			{ user_id: 'p03', rank: 2 },
			{ user_id: 'p06', rank: 2 }
		]);
		await advanceTo(clock.now + 10 * MIN, MIN);

		// --- (g) the books ----------------------------------------------------------------------
		const finalReference = expectedStandings(db, SEASON_ID);
		expect(
			q<{ user_id: string; rank: number; points: number }>(
				'SELECT user_id, rank, points FROM season_standing WHERE season_id = ? ORDER BY rank',
				SEASON_ID
			).map((r) => [r.user_id, r.rank, Math.round(r.points * POINTS_DEN)])
		).toEqual(finalReference.rows.map((r) => [r.userId, r.rank, r.num]));
		expect(auditChainValid(db), 'the audit hash chain verifies').toBe(true);
		const transitions = q<{ payload: string }>(
			"SELECT payload FROM audit_log WHERE action = 'season.transition' ORDER BY seq"
		).map(
			(r) =>
				(JSON.parse(r.payload) as { from: string; to: string }).from +
				'>' +
				(JSON.parse(r.payload) as { to: string }).to
		);
		expect(transitions).toEqual(['live>closing', 'closing>review']);
		const purges = q<{ dedupe_key: string }>(
			"SELECT dedupe_key FROM outbox WHERE kind = 'cf_purge' ORDER BY dedupe_key"
		).map((r) => r.dedupe_key);
		expect(purges).toEqual(
			expect.arrayContaining([
				`cf_purge:season:${SEASON_ID}:closing`,
				`cf_purge:season:${SEASON_ID}:review`,
				`cf_purge:season:${SEASON_ID}:final`
			])
		);
		expect(purges.filter((k) => k.startsWith('cf_purge:revoke:'))).toHaveLength(1);
		expect(new Set(purges).size).toBe(purges.length);
		expect(fetched.every((f) => f.path.startsWith('/api/'))).toBe(true);
		expect(mock.requests.every((r) => r.userAgent === config.userAgent)).toBe(true);

		const tournaments = q<Record<string, unknown>>(
			`SELECT lichess_id, kind, status, created_by_portal, perf, bracket_cap, field_size FROM tournament ORDER BY lichess_id`
		);
		const standings = q<{ user_id: string; rank: number; points: number; breakdown: string }>(
			'SELECT user_id, rank, points, breakdown FROM season_standing WHERE season_id = ? ORDER BY rank',
			SEASON_ID
		).map((r) => ({
			userId: r.user_id,
			rank: r.rank,
			points: r.points,
			counted: (
				JSON.parse(r.breakdown) as {
					tournamentId: string;
					counted?: boolean;
					rank: number | null;
					pointsNum: number;
				}[]
			).map((b) => [
				one<{ lichess_id: string }>(
					'SELECT lichess_id FROM tournament WHERE id = ?',
					b.tournamentId
				)!.lichess_id,
				b.counted === true,
				b.rank,
				b.pointsNum
			])
		}));
		const dump = [
			'audit_log',
			'organizer_intent',
			'sync_run',
			'sync_state',
			'outbox',
			'flag_report',
			'lichess_snapshot'
		]
			.map((table) => JSON.stringify(q(`SELECT * FROM ${table}`)))
			.join('\n');
		return {
			state: {
				season: { status: seasonRow().status },
				tournaments,
				standings,
				trophies: q(
					'SELECT user_id, rank, shared, revoked_at IS NOT NULL AS revoked FROM trophy ORDER BY rank, user_id'
				),
				podium: podium,
				results: q('SELECT COUNT(*) AS n FROM tournament_result WHERE final = 1')
			},
			trace: actions(),
			maxInflight,
			crashes,
			logText: logs.join('\n'),
			dbText: dump
		};
	} finally {
		for (const spy of spies) spy.mockRestore();
		await runtime.stop().catch(() => undefined);
		await mock.close();
		resetDirty();
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	}
}
