import { eq } from 'drizzle-orm';
import type { LichessClient } from '../../src/lib/server/lichess/client.ts';
import { organizerIntent } from '../../src/lib/server/db/schema.ts';
import type { OrganizerContext } from '../../src/lib/server/organizer/index.ts';
import type { ArenaSpec, SwissSpec } from '../../src/lib/server/organizer/index.ts';
import { FIXTURE_NOW } from '../mock-lichess/fixtures.ts';
import type { MockLichess } from '../mock-lichess/server.ts';
import { createHarness, seedSeason, DAY, SEASON_ID, type Harness } from '../sync/harness.ts';

export { DAY, FIXTURE_NOW, SEASON_ID };

export interface OrganizerHarness extends Harness {
	ctx(overrides?: Partial<OrganizerContext>): OrganizerContext;
}

/** The sync harness (mock Lichess, migrated memory db, manual clock) plus a live season. */
export async function organizerHarness(): Promise<OrganizerHarness> {
	const harness = await createHarness();
	seedSeason(harness.db, harness.clock.now);
	return {
		...harness,
		ctx: (overrides = {}) => ({
			db: harness.db,
			client: harness.client,
			tokens: harness.tokens,
			now: () => harness.clock.now,
			...overrides
		})
	};
}

export const arenaSpec = (overrides: Partial<ArenaSpec> = {}): ArenaSpec => ({
	kind: 'arena',
	name: 'Blitz Arena 1',
	clock: { limitSeconds: 300, incrementSeconds: 0 },
	startsAt: FIXTURE_NOW + 2 * DAY,
	minutes: 60,
	...overrides
});

export const swissSpec = (overrides: Partial<SwissSpec> = {}): SwissSpec => ({
	kind: 'swiss',
	name: 'Blitz Swiss 1',
	clock: { limitSeconds: 180, incrementSeconds: 2 },
	startsAt: FIXTURE_NOW + 2 * DAY,
	rounds: 7,
	roundIntervalSeconds: 10,
	...overrides
});

/** A client whose listed methods are replaced; everything else goes to the real client. */
type Overrides = {
	[K in keyof LichessClient]?: LichessClient[K] extends (...args: infer A) => infer R
		? (...args: A) => R
		: never;
};

export function withClient(client: LichessClient, overrides: Overrides): LichessClient {
	return new Proxy(client, {
		get(target, property) {
			const override = overrides[property as keyof LichessClient] as unknown;
			if (override) return override;
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
}

/** Organizer writes that reached the mock (creation, update, edit, terminate). */
export const writes = (mock: MockLichess) =>
	mock.requests.filter((r) => r.method === 'POST' && /^\/api\/(tournament|swiss)/.test(r.path));

export const intents = (h: Harness, kind?: string) =>
	(kind
		? h.db
				.select()
				.from(organizerIntent)
				.where(eq(organizerIntent.kind, kind as 'create_arena'))
		: h.db.select().from(organizerIntent)
	).all();
