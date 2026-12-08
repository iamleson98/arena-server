import { isHttpError, isRedirect, type ActionFailure } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { vi } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { stepUpLimits } from '../../src/lib/server/auth/stepup/limits.ts';
import { userActor } from '../../src/lib/server/db/ids.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import {
	auditLog,
	season,
	seasonParticipant,
	session,
	user
} from '../../src/lib/server/db/schema.ts';
import { ORIGIN, makeEvent, stubAuthEnv } from '../auth/harness.ts';
import { codeAt, enrolAdmin } from '../auth/stepup-fixture.ts';
import { nameKey } from '../../src/lib/schemas/profile.ts';

export const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
export const DAY = 86_400_000;
export const SEASON = 'season-1';
/** The enrolled admin's user id, and the audit actor it writes as. */
export const ADMIN = 900;
export const ADMIN_ACTOR = userActor(ADMIN);
export { ORIGIN, codeAt };

/** A migrated in-memory database, an enrolled admin and the clock stopped at `NOW`. */
export function boot(): void {
	stubAuthEnv({ DATABASE_PATH: ':memory:' });
	closeDb();
	migrateDb(db());
	enrolAdmin(db(), ADMIN, NOW);
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
}

export function shutdown(): void {
	vi.useRealTimers();
	closeDb();
	vi.unstubAllEnvs();
	for (const limiter of Object.values(stepUpLimits)) limiter.reset();
}

/** An admin session; `steppedUp` false is one that never passed the second factor. */
export function login(steppedUp = true): string {
	const { token } = createSession(db(), {
		userId: ADMIN,
		admin: true,
		userAgent: 'ua',
		now: Date.now()
	});
	if (steppedUp) {
		db()
			.update(session)
			.set({ adminVerifiedUntil: Date.now() + 5 * 3_600_000 })
			.where(eq(session.id, sha256Hex(token)))
			.run();
	}
	return token;
}

/** The authenticator code of a fresh 30 second step (each code is spent by the action that uses it). */
export function freshCode(): string {
	vi.setSystemTime(Date.now() + 31_000);
	return codeAt(Date.now());
}

export type Outcome =
	| { kind: 'refused'; status: number }
	| { kind: 'success'; data: Record<string, unknown> }
	| { kind: 'failure'; status: number; data: Record<string, unknown> }
	| { kind: 'redirect'; location: string }
	| { kind: 'error'; status: number; body: Record<string, unknown> };

type Handler = (event: never) => unknown;

export interface Call {
	route: string;
	params?: Record<string, string>;
	/** `?lang=en` etc. */
	query?: string;
	form?: Record<string, string | string[]>;
	token?: string;
	origin?: string;
}

/** Runs an action (or load) behind the real `handle` hook, like a browser form post would. */
export async function act(run: Handler, call: Call, method = 'POST'): Promise<Outcome> {
	const form = call.form
		? Object.entries(call.form).flatMap(([name, value]) =>
				(Array.isArray(value) ? value : [value]).map((item): [string, string] => [
					name,
					item
				])
			)
		: [];
	const path = call.route.replace(/\[(\w+)\]/g, (_, key: string) => call.params?.[key] ?? key);
	const made = makeEvent({
		url: `${ORIGIN}${path}${call.query ?? ''}`,
		method,
		route: call.route,
		headers: {
			'sec-fetch-site': call.origin && call.origin !== ORIGIN ? 'cross-site' : 'same-origin',
			'sec-fetch-mode': method === 'GET' ? 'navigate' : 'cors',
			...(method === 'GET' ? {} : { origin: call.origin ?? ORIGIN }),
			...(call.token ? { cookie: `__Host-session=${call.token}` } : {})
		}
	});
	if (method !== 'GET') {
		(made.event as unknown as { request: Request }).request = new Request(
			made.event.request.url,
			{
				method,
				headers: new Headers(made.event.request.headers),
				body: new URLSearchParams(form)
			}
		);
	}
	(made.event as unknown as { params: Record<string, string> }).params = call.params ?? {};
	let outcome: Outcome | null = null;
	const response = await handle({
		event: made.event,
		resolve: (async () => {
			try {
				const value = await run(made.event as never);
				const failure = value as Partial<ActionFailure<Record<string, unknown>>> | null;
				outcome =
					failure &&
					typeof failure === 'object' &&
					'status' in failure &&
					'data' in failure
						? {
								kind: 'failure',
								status: failure.status as number,
								data: failure.data as Record<string, unknown>
							}
						: { kind: 'success', data: (value ?? {}) as Record<string, unknown> };
			} catch (thrown) {
				if (isRedirect(thrown)) outcome = { kind: 'redirect', location: thrown.location };
				else if (isHttpError(thrown)) {
					outcome = {
						kind: 'error',
						status: thrown.status,
						body: thrown.body as unknown as Record<string, unknown>
					};
				} else throw thrown;
			}
			return new Response('ok');
		}) as Parameters<typeof handle>[0]['resolve']
	});
	return outcome ?? { kind: 'refused', status: response.status };
}

export const errors = (outcome: Outcome): string[] => {
	if (outcome.kind !== 'failure') return [];
	return Object.values((outcome.data.errors ?? {}) as Record<string, string[]>).flat();
};

export const auditActions = (): string[] =>
	db()
		.select({ action: auditLog.action })
		.from(auditLog)
		.orderBy(auditLog.seq)
		.all()
		.map((row) => row.action);

export const lastAudit = (action: string) =>
	db()
		.select()
		.from(auditLog)
		.all()
		.filter((row) => row.action === action)
		.at(-1);

/** A live season with a window around `NOW`. */
export function addSeason(over: Partial<typeof season.$inferInsert> = {}): string {
	const id = over.id ?? SEASON;
	db()
		.insert(season)
		.values({
			id,
			name: 'Season 1',
			perfs: ['blitz'],
			startsAt: NOW - 10 * DAY,
			endsAt: NOW + 60 * DAY,
			status: 'live',
			config: {},
			registration: 'open',
			createdAt: NOW - 20 * DAY,
			...over
		})
		.run();
	return id;
}

/** The display name of player `id` unless a test picks one: `P1`, `P2`... */
export const nameOf = (id: number): string => `P${id}`;

/** A player (user `id`, named `P<id>` unless given a name) taking part in a season. */
export function addPlayer(
	id: number,
	status = 'active',
	seasonId = SEASON,
	over: Partial<typeof user.$inferInsert> = {}
): void {
	const name = over.displayName ?? nameOf(id);
	db()
		.insert(user)
		.values({
			id,
			displayName: name,
			nameKey: nameKey(name),
			birthDate: '2000-01-01',
			rulesAcceptedAt: NOW - 100 * DAY,
			createdAt: NOW - 100 * DAY,
			...over
		})
		.onConflictDoNothing()
		.run();
	db()
		.insert(seasonParticipant)
		.values({ seasonId, userId: id, joinedAt: NOW - 5 * DAY, status })
		.run();
}
