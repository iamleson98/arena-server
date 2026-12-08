import { LichessClient } from '../../src/lib/server/lichess/client.ts';
import { Lane, type LaneOptions } from '../../src/lib/server/lichess/lane.ts';
import type { OrganizerTokenProvider } from '../../src/lib/server/lichess/token.ts';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { season, seasonParticipant } from '../../src/lib/server/db/schema.ts';
import { ensureUsers } from '../../src/lib/server/sync/mirror.ts';
import type {
	JobContext,
	JobDefinition,
	JobResult,
	SyncConfig
} from '../../src/lib/server/sync/types.ts';
import { FIXTURE_NOW, ORGANIZER, TEAM_ID } from '../mock-lichess/fixtures.ts';
import { startMockLichess, type MockLichess } from '../mock-lichess/server.ts';

export const SEASON_ID = 'season-1';
export const DAY = 86_400_000;

export interface Harness {
	db: Db;
	mock: MockLichess;
	lane: Lane;
	client: LichessClient;
	clock: { now: number };
	config: SyncConfig;
	tokens: OrganizerTokenProvider;
	context(signal?: AbortSignal): JobContext;
	run(job: JobDefinition, signal?: AbortSignal): Promise<JobResult>;
	close(): Promise<void>;
}

/** An in-memory migrated database, the mock Lichess and a lane with no gap, on a manual clock. */
export async function createHarness(laneOptions: Partial<LaneOptions> = {}): Promise<Harness> {
	const mock = await startMockLichess(FIXTURE_NOW);
	const db = openDatabase(':memory:');
	migrateDb(db);
	const clock = { now: FIXTURE_NOW };
	const config: SyncConfig = {
		enabled: true,
		userAgent: 'chess-arena-tests (tests@example.org)',
		baseUrl: mock.url,
		teamId: undefined,
		lockPath: '',
		allowInsecureBaseUrl: true,
		tickMs: 1000,
		minGapMs: 0
	};
	const tokens: OrganizerTokenProvider = {
		current: () =>
			Promise.resolve({
				status: 'valid',
				credential: { token: 'organizer-secret', lichessId: ORGANIZER, scopes: [] }
			})
	};
	const lane = new Lane({
		userAgent: config.userAgent,
		baseUrl: mock.url,
		minGapMs: 0,
		retryBaseMs: 1,
		now: () => clock.now,
		allowInsecure: true,
		organizerToken: async () => {
			const state = await tokens.current();
			return state.status === 'valid' ? state.credential.token : undefined;
		},
		...laneOptions
	});
	const client = new LichessClient(lane);
	const context = (signal: AbortSignal = new AbortController().signal): JobContext => ({
		db,
		client,
		lane,
		tokens,
		config,
		now: () => clock.now,
		signal
	});
	return {
		db,
		mock,
		lane,
		client,
		clock,
		config,
		tokens,
		context,
		run: (job, signal) => job.run(context(signal)),
		async close() {
			lane.close();
			await mock.close();
			db.$client.close();
		}
	};
}

/** A live season on the team with four active participants (users exist before the first sync). */
export function seedSeason(db: Db, now: number = FIXTURE_NOW): void {
	db.insert(season)
		.values({
			id: SEASON_ID,
			name: 'Season 1',
			perfs: ['blitz'],
			startsAt: now - 30 * DAY,
			endsAt: now + 30 * DAY,
			status: 'live',
			config: {},
			teamId: TEAM_ID,
			createdAt: now - 31 * DAY
		})
		.run();
	const people = ['alice', 'bob', 'carol', 'dave'];
	ensureUsers(
		db,
		people.map((id) => ({ id, username: id[0]!.toUpperCase() + id.slice(1) })),
		now
	);
	for (const userId of people) {
		db.insert(seasonParticipant)
			.values({ seasonId: SEASON_ID, userId, joinedAt: now - 20 * DAY, status: 'active' })
			.run();
	}
}
