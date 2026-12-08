import { and, eq, inArray, ne, notInArray, or } from 'drizzle-orm';
import {
	organizerIntent,
	season,
	seasonParticipant,
	tournament,
	user,
	type IntentKind,
	type IntentStatus
} from '../db/schema.ts';
import { getJson, setJson, type Conn } from '../sync/state.ts';
import { lichessDay, type SeasonRecord, type UsedQuota, type ValidatedPlan } from './plan.ts';

export type IntentRow = typeof organizerIntent.$inferSelect;
export type { IntentKind, IntentStatus };

export interface NewIntent {
	id: string;
	kind: IntentKind;
	seasonId: string | null;
	dedupeKey: string;
	payload: Record<string, unknown>;
	marker?: string;
	createdBy: string;
}

export const getIntent = (conn: Conn, id: string): IntentRow | undefined =>
	conn.select().from(organizerIntent).where(eq(organizerIntent.id, id)).get();

export const findIntent = (
	conn: Conn,
	kind: IntentKind,
	dedupeKey: string
): IntentRow | undefined =>
	conn
		.select()
		.from(organizerIntent)
		.where(and(eq(organizerIntent.kind, kind), eq(organizerIntent.dedupeKey, dedupeKey)))
		.get();

/** Inserts a `planned` intent, or returns the row that already owns the (kind, dedupe key). */
export function insertIntent(
	conn: Conn,
	intent: NewIntent,
	now: number
): { row: IntentRow; created: boolean } {
	const inserted = conn
		.insert(organizerIntent)
		.values({
			id: intent.id,
			kind: intent.kind,
			seasonId: intent.seasonId,
			dedupeKey: intent.dedupeKey,
			payload: intent.payload,
			marker: intent.marker ?? null,
			createdAt: now,
			updatedAt: now,
			createdBy: intent.createdBy
		})
		.onConflictDoNothing({ target: [organizerIntent.kind, organizerIntent.dedupeKey] })
		.run();
	const row = findIntent(conn, intent.kind, intent.dedupeKey);
	if (!row) throw new Error('organizer intent vanished after insert');
	return { row, created: inserted.changes === 1 };
}

export interface IntentPatch {
	status: IntentStatus;
	attempts?: number;
	lichessId?: string;
	lastError?: string | null;
}

/** Compare-and-set on status and attempts; false when another caller moved the row first. */
export function moveIntent(
	conn: Conn,
	row: Pick<IntentRow, 'id' | 'status' | 'attempts'>,
	patch: IntentPatch,
	now: number
): boolean {
	const result = conn
		.update(organizerIntent)
		.set({
			status: patch.status,
			attempts: patch.attempts ?? row.attempts,
			updatedAt: now,
			...(patch.lichessId === undefined ? {} : { lichessId: patch.lichessId }),
			...(patch.lastError === undefined ? {} : { lastError: patch.lastError })
		})
		.where(
			and(
				eq(organizerIntent.id, row.id),
				eq(organizerIntent.status, row.status),
				eq(organizerIntent.attempts, row.attempts)
			)
		)
		.run();
	return result.changes === 1;
}

/**
 * The creation intent behind a tournament marker (`[sa:<ULID>]` in an arena description). The
 * discover job calls this to decide whether an organizer-created tournament is one of ours; the
 * match alone proves nothing (anyone can copy a marker): the caller must also check that the
 * tournament was created by the organizer account.
 */
export function findIntentByMarker(conn: Conn, marker: string): IntentRow | undefined {
	return conn.select().from(organizerIntent).where(eq(organizerIntent.marker, marker)).get();
}

/**
 * Swiss descriptions are not readable through the API, so a swiss is matched to its intent by
 * name and start time (the dedupe key of a creation makes that pair unique per season).
 */
export function findSwissIntent(
	conn: Conn,
	match: { name: string; startsAt: number }
): IntentRow | undefined {
	return conn
		.select()
		.from(organizerIntent)
		.where(
			and(
				eq(organizerIntent.kind, 'create_swiss'),
				ne(organizerIntent.status, 'failed'),
				ne(organizerIntent.status, 'abandoned')
			)
		)
		.all()
		.find((row) => {
			const spec = (row.payload as { plan?: ValidatedPlan }).plan?.spec;
			return spec?.name === match.name && spec.startsAt === match.startsAt;
		});
}

export const unfinishedIntents = (conn: Conn, kinds?: readonly IntentKind[]): IntentRow[] => {
	const open = inArray(organizerIntent.status, ['planned', 'sent']);
	return conn
		.select()
		.from(organizerIntent)
		.where(kinds ? and(open, inArray(organizerIntent.kind, [...kinds])) : open)
		.all();
};

// --- creation quota (sync_state) ---------------------------------------------------------------

const quotaKey = (visibility: 'public' | 'private', day: string) =>
	`organizer_quota:${visibility}:${day}`;

export function usedQuota(conn: Conn, now: number): UsedQuota {
	const day = lichessDay(now);
	return {
		public: getJson<number>(conn, quotaKey('public', day)) ?? 0,
		private: getJson<number>(conn, quotaKey('private', day)) ?? 0
	};
}

/** Counts one send (or releases one: `delta` -1) for the Lichess day of `now`. */
export function addQuota(conn: Conn, now: number, isPrivate: boolean, delta: 1 | -1): void {
	const key = quotaKey(isPrivate ? 'private' : 'public', lichessDay(now));
	const current = getJson<number>(conn, key) ?? 0;
	setJson(conn, key, Math.max(0, current + delta), now);
}

// --- season, participants, tournaments -----------------------------------------------------

export function loadSeason(conn: Conn, seasonId: string): SeasonRecord | undefined {
	const row = conn.select().from(season).where(eq(season.id, seasonId)).get();
	if (!row) return undefined;
	return {
		id: row.id,
		teamId: row.teamId,
		status: row.status as SeasonRecord['status'],
		startsAt: row.startsAt,
		endsAt: row.endsAt,
		perfs: row.perfs,
		config: row.config
	};
}

/** Lichess ids of the active, unflagged participants: the content of an `allowList`. */
export function activeAllowList(conn: Conn, seasonId: string): string[] {
	return conn
		.select({ id: user.lichessId })
		.from(seasonParticipant)
		.innerJoin(user, eq(user.lichessId, seasonParticipant.userId))
		.where(
			and(
				eq(seasonParticipant.seasonId, seasonId),
				eq(seasonParticipant.status, 'active'),
				eq(user.disabled, false),
				eq(user.tosViolation, false)
			)
		)
		.all()
		.map((row) => row.id)
		.sort();
}

/** Start times of the season's portal tournaments plus plans not yet on Lichess. */
export function scheduledStartsAt(conn: Conn, seasonId: string): number[] {
	const mirrored = conn
		.select({ startsAt: tournament.startsAt })
		.from(tournament)
		.where(
			and(
				eq(tournament.seasonId, seasonId),
				eq(tournament.createdByPortal, true),
				notInArray(tournament.status, ['cancelled', 'terminated'])
			)
		)
		.all()
		.map((row) => row.startsAt);
	const planned = conn
		.select()
		.from(organizerIntent)
		.where(
			and(
				eq(organizerIntent.seasonId, seasonId),
				or(
					eq(organizerIntent.kind, 'create_arena'),
					eq(organizerIntent.kind, 'create_swiss')
				),
				or(eq(organizerIntent.status, 'planned'), eq(organizerIntent.status, 'sent'))
			)
		)
		.all()
		.flatMap((row) => {
			const startsAt = (row.payload as { plan?: ValidatedPlan }).plan?.spec.startsAt;
			return typeof startsAt === 'number' ? [startsAt] : [];
		});
	return [...mirrored, ...planned];
}

export function findTournament(conn: Conn, lichessId: string) {
	return conn.select().from(tournament).where(eq(tournament.lichessId, lichessId)).get();
}

export interface MirrorInput {
	lichessId: string;
	marker: string;
	seasonId: string;
	plan: ValidatedPlan;
}

/**
 * Mirrors a tournament the organizer just created: `created_by_portal = 1`, marker, perf and the
 * bracket cap (D-26). The discover job upserts the same row by Lichess id later.
 */
export function upsertPortalTournament(conn: Conn, input: MirrorInput): void {
	const { plan, lichessId } = input;
	const { spec } = plan;
	const values = {
		kind: spec.kind,
		seasonId: input.seasonId,
		name: spec.name,
		clock: `${spec.clock.limitSeconds}+${spec.clock.incrementSeconds}`,
		startsAt: spec.startsAt,
		minutes: spec.kind === 'arena' ? spec.minutes : null,
		rounds: spec.kind === 'swiss' ? spec.rounds : null,
		createdByPortal: true,
		perf: plan.perf,
		bracketCap: spec.maxRating ?? null
	};
	const existing = findTournament(conn, lichessId);
	if (existing) {
		conn.update(tournament)
			.set({ ...values, marker: existing.marker ?? input.marker })
			.where(eq(tournament.id, existing.id))
			.run();
		return;
	}
	conn.insert(tournament)
		.values({
			id: crypto.randomUUID(),
			lichessId,
			status: 'created',
			marker: input.marker,
			conditions: {
				teamMember: plan.teamId,
				minRatedGames: plan.minRatedGames,
				minAccountAgeInDays: plan.accountAgeDays ?? undefined,
				allowListed: plan.allowList !== null,
				private: plan.isPrivate
			},
			...values
		})
		.run();
}
