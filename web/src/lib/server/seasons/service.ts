import { and, eq, gt, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import {
	REGISTRATION_MODES,
	appeal,
	flagReport,
	rulesVersion,
	season,
	seasonLive,
	seasonParticipant,
	seasonStanding,
	tournament,
	user
} from '../db/schema.ts';
import { canonicalJson } from '../organizer/audit.ts';
import { ulid } from '../organizer/ids.ts';
import { getCurrentRules } from '../participation/rules.ts';
import { PROFILE_MAX_AGE_MS } from '../participation/join.ts';
import { DAY_MS, closingCapAt, type SeasonState } from '../season/index.ts';
import { audit } from '../standings/audit.ts';
import { effectiveConfig, mergeConfig, SeasonConfigPatch } from './config.ts';

const PERF = z.string().regex(/^[A-Za-z0-9]{1,32}$/);
const MIN_SEASON_MS = DAY_MS;
const MAX_SEASON_MS = 400 * DAY_MS;

const Fields = {
	name: z.string().trim().min(2).max(80),
	perfs: z.array(PERF).min(1).max(8),
	startsAt: z.number().int(),
	endsAt: z.number().int(),
	teamId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
	registration: z.enum(REGISTRATION_MODES),
	rulesVersion: z.string().min(1).max(64).nullable(),
	config: z.unknown()
};

export const CreateSeasonInput = z.object({
	name: Fields.name,
	perfs: Fields.perfs.default(['blitz']),
	startsAt: Fields.startsAt,
	endsAt: Fields.endsAt,
	teamId: Fields.teamId,
	registration: Fields.registration.default('open'),
	/** Default: the rules in force now. */
	rulesVersion: Fields.rulesVersion.optional(),
	/** A patch over the defaults (see `SeasonConfigPatch`). */
	config: Fields.config.default({})
});
export type CreateSeasonInput = z.input<typeof CreateSeasonInput>;

export const UpdateSeasonInput = z
	.strictObject({
		name: Fields.name,
		perfs: Fields.perfs,
		startsAt: Fields.startsAt,
		endsAt: Fields.endsAt,
		teamId: Fields.teamId,
		registration: Fields.registration,
		rulesVersion: Fields.rulesVersion,
		config: SeasonConfigPatch
	})
	.partial();
export type UpdateSeasonInput = z.input<typeof UpdateSeasonInput>;

export type SeasonError =
	| 'invalid_input'
	| 'invalid_window'
	| 'invalid_config'
	| 'unknown_rules_version'
	| 'team_in_use'
	| 'unknown_season'
	| 'season_final'
	| 'field_locked'
	| 'registration_not_loosenable'
	| 'tournaments_outside_window'
	| 'conflict';

export type SeasonResult<T> =
	({ ok: true } & T) | { ok: false; error: SeasonError; issues?: string[] };

const zodIssues = (error: z.ZodError): string[] =>
	error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`);

const windowOk = (startsAt: number, endsAt: number): boolean =>
	endsAt - startsAt >= MIN_SEASON_MS && endsAt - startsAt <= MAX_SEASON_MS;

const rulesExist = (conn: Pick<Db, 'select'>, version: string): boolean =>
	conn
		.select({ v: rulesVersion.version })
		.from(rulesVersion)
		.where(eq(rulesVersion.version, version))
		.get() !== undefined;

/** Another unfinished season of the same Lichess team over an overlapping window. */
function teamBusy(
	conn: Pick<Db, 'select'>,
	teamId: string,
	startsAt: number,
	endsAt: number,
	exceptId: string | null
): boolean {
	return (
		conn
			.select({ id: season.id })
			.from(season)
			.where(
				and(
					eq(season.teamId, teamId),
					ne(season.status, 'final'),
					exceptId === null ? undefined : ne(season.id, exceptId),
					lt(season.startsAt, endsAt),
					gt(season.endsAt, startsAt)
				)
			)
			.get() !== undefined
	);
}

/**
 * Creates a `scheduled` season: the config is validated and stored whole (defaults merged in), the
 * window must be sane and the team not busy with an overlapping season. Audited.
 */
export function createSeason(
	db: Db,
	input: CreateSeasonInput,
	actor: string,
	now: number = Date.now()
): SeasonResult<{ seasonId: string }> {
	const parsed = CreateSeasonInput.safeParse(input);
	if (!parsed.success)
		return { ok: false, error: 'invalid_input', issues: zodIssues(parsed.error) };
	const data = parsed.data;
	if (!windowOk(data.startsAt, data.endsAt) || data.endsAt <= now) {
		return { ok: false, error: 'invalid_window' };
	}
	const config = mergeConfig(null, data.config);
	if (!config.ok) return { ok: false, error: 'invalid_config', issues: config.issues };
	return db.transaction((tx): SeasonResult<{ seasonId: string }> => {
		const rules =
			data.rulesVersion === undefined
				? (getCurrentRules(tx, now)?.version ?? null)
				: data.rulesVersion;
		if (rules !== null && !rulesExist(tx, rules)) {
			return { ok: false, error: 'unknown_rules_version' };
		}
		if (teamBusy(tx, data.teamId, data.startsAt, data.endsAt, null)) {
			return { ok: false, error: 'team_in_use' };
		}
		const seasonId = ulid(now);
		tx.insert(season)
			.values({
				id: seasonId,
				name: data.name,
				perfs: data.perfs,
				startsAt: data.startsAt,
				endsAt: data.endsAt,
				status: 'scheduled',
				config: config.stored,
				rulesVersion: rules,
				teamId: data.teamId,
				registration: data.registration,
				createdAt: now
			})
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'season.create',
			target: seasonId,
			payload: {
				seasonId,
				name: data.name,
				perfs: data.perfs,
				startsAt: data.startsAt,
				endsAt: data.endsAt,
				teamId: data.teamId,
				registration: data.registration,
				rulesVersion: rules,
				config: config.stored
			}
		});
		return { ok: true, seasonId };
	});
}

/** After the season is live only these may change (the rest would alter the rules of a running game). */
const LIVE_FIELDS: readonly string[] = ['name', 'registration'];
const OPENNESS: Record<string, number> = { open: 0, approval: 1, invite_only: 2 };

type Change = { from: unknown; to: unknown };

/**
 * Edits a season. While `scheduled` every field may change (config as a patch, diffs audited); from
 * `live` on only the name and a registration mode that is not stricter than today's, so
 * registration can never be closed on people who were promised it open; nothing after `final`.
 */
export function updateSeason(
	db: Db,
	seasonId: string,
	patch: UpdateSeasonInput,
	actor: string,
	now: number = Date.now()
): SeasonResult<{ changed: boolean; changes: Record<string, Change> }> {
	const parsed = UpdateSeasonInput.safeParse(patch);
	if (!parsed.success)
		return { ok: false, error: 'invalid_input', issues: zodIssues(parsed.error) };
	const data = parsed.data;
	return db.transaction(
		(tx): SeasonResult<{ changed: boolean; changes: Record<string, Change> }> => {
			const row = tx.select().from(season).where(eq(season.id, seasonId)).get();
			if (!row) return { ok: false, error: 'unknown_season' };
			if (row.status === 'final') return { ok: false, error: 'season_final' };
			const scheduled = row.status === 'scheduled';
			const locked = Object.keys(data).filter(
				(key) => !scheduled && !LIVE_FIELDS.includes(key)
			);
			if (locked.length > 0) return { ok: false, error: 'field_locked', issues: locked };
			if (
				data.registration !== undefined &&
				!scheduled &&
				(OPENNESS[data.registration] ?? 0) > (OPENNESS[row.registration] ?? 0)
			) {
				return { ok: false, error: 'registration_not_loosenable' };
			}

			const changes: Record<string, Change> = {};
			const values: Partial<typeof season.$inferInsert> = {};
			const set = <
				K extends
					| 'name'
					| 'perfs'
					| 'startsAt'
					| 'endsAt'
					| 'teamId'
					| 'registration'
					| 'rulesVersion'
			>(
				key: K,
				next: (typeof season.$inferInsert)[K] | undefined
			) => {
				if (next === undefined || canonicalJson(next) === canonicalJson(row[key])) return;
				changes[key] = { from: row[key], to: next };
				values[key] = next;
			};
			set('name', data.name);
			set('perfs', data.perfs);
			set('startsAt', data.startsAt);
			set('endsAt', data.endsAt);
			set('teamId', data.teamId);
			set('registration', data.registration);
			set('rulesVersion', data.rulesVersion);

			if (data.config !== undefined) {
				const merged = mergeConfig(row.config, data.config);
				if (!merged.ok)
					return { ok: false, error: 'invalid_config', issues: merged.issues };
				for (const key of Object.keys(merged.stored)) {
					if (canonicalJson(merged.stored[key]) !== canonicalJson(row.config[key])) {
						changes[`config.${key}`] = {
							from: row.config[key] ?? null,
							to: merged.stored[key]
						};
					}
				}
				if (Object.keys(changes).some((k) => k.startsWith('config.')))
					values.config = merged.stored;
			}
			if (Object.keys(changes).length === 0) return { ok: true, changed: false, changes };

			const startsAt = values.startsAt ?? row.startsAt;
			const endsAt = values.endsAt ?? row.endsAt;
			if (
				(values.startsAt !== undefined || values.endsAt !== undefined) &&
				(!windowOk(startsAt, endsAt) || endsAt <= now)
			) {
				return { ok: false, error: 'invalid_window' };
			}
			const outside = tx
				.select({ id: tournament.id })
				.from(tournament)
				.where(
					and(
						eq(tournament.seasonId, seasonId),
						or(lt(tournament.startsAt, startsAt), gt(tournament.startsAt, endsAt - 1))
					)
				)
				.get();
			if ((values.startsAt !== undefined || values.endsAt !== undefined) && outside) {
				return { ok: false, error: 'tournaments_outside_window' };
			}
			const teamId = values.teamId ?? row.teamId;
			if (
				(values.teamId !== undefined ||
					values.startsAt !== undefined ||
					values.endsAt !== undefined) &&
				teamBusy(tx, teamId, startsAt, endsAt, seasonId)
			) {
				return { ok: false, error: 'team_in_use' };
			}
			if (values.rulesVersion != null && !rulesExist(tx, values.rulesVersion)) {
				return { ok: false, error: 'unknown_rules_version' };
			}
			const done = tx
				.update(season)
				.set(values)
				.where(and(eq(season.id, seasonId), eq(season.status, row.status)))
				.run();
			if (done.changes !== 1) return { ok: false, error: 'conflict' };
			audit(tx, {
				at: now,
				actor,
				action: 'season.update',
				target: seasonId,
				payload: { seasonId, status: row.status, changes }
			});
			return { ok: true, changed: true, changes };
		}
	);
}

export interface SeasonListing {
	id: string;
	name: string;
	status: string;
	startsAt: number;
	endsAt: number;
	registration: string;
	teamId: string;
	rulesVersion: string | null;
}

/** Every season, newest window first. */
export function listSeasons(db: Db): SeasonListing[] {
	return db
		.select({
			id: season.id,
			name: season.name,
			status: season.status,
			startsAt: season.startsAt,
			endsAt: season.endsAt,
			registration: season.registration,
			teamId: season.teamId,
			rulesVersion: season.rulesVersion
		})
		.from(season)
		.orderBy(sql`${season.startsAt} DESC`, season.id)
		.all();
}

export interface SeasonOverview {
	id: string;
	name: string;
	status: SeasonState;
	participants: Record<string, number>;
	tournaments: Record<string, number>;
	/** Remaining state changes with the time they become due; the last one is the owner's finalise. */
	nextTransitions: { to: SeasonState; at: number; automatic: boolean }[];
	/** Inputs of the freshness banner; null when nothing was computed yet. */
	freshness: {
		standingsComputedAt: number | null;
		liveComputedAt: number | null;
		/** Active or pending participants whose mirrored profile is missing or older than 6 h. */
		staleProfiles: number;
	};
	openAppeals: number;
	openFlagReports: number;
}

const counts = (rows: { key: string; n: number }[]): Record<string, number> =>
	Object.fromEntries(rows.map((r) => [r.key, r.n]));

/** The admin dashboard of one season, from the mirror only. */
export function getSeasonOverview(db: Db, seasonId: string, now: number): SeasonOverview | null {
	const row = db.select().from(season).where(eq(season.id, seasonId)).get();
	if (!row) return null;
	const cfg = effectiveConfig(row);
	const status = row.status as SeasonState;
	const order: SeasonState[] = ['scheduled', 'live', 'closing', 'review', 'final'];
	const due: Record<string, { at: number; automatic: boolean } | undefined> = {
		live: { at: row.startsAt, automatic: true },
		closing: { at: row.endsAt, automatic: true },
		review: { at: closingCapAt(row, cfg.closingCapMs), automatic: true },
		final: row.reviewEndsAt === null ? undefined : { at: row.reviewEndsAt, automatic: false }
	};
	const nextTransitions = order
		.slice(order.indexOf(status) + 1)
		.flatMap((to) => (due[to] ? [{ to, ...due[to] }] : []));
	const participantRows = db
		.select({ key: seasonParticipant.status, n: sql<number>`count(*)` })
		.from(seasonParticipant)
		.where(eq(seasonParticipant.seasonId, seasonId))
		.groupBy(seasonParticipant.status)
		.all();
	const tournamentRows = db
		.select({ key: tournament.status, n: sql<number>`count(*)` })
		.from(tournament)
		.where(eq(tournament.seasonId, seasonId))
		.groupBy(tournament.status)
		.all();
	const standings = db
		.select({ at: sql<number | null>`max(${seasonStanding.computedAt})` })
		.from(seasonStanding)
		.where(eq(seasonStanding.seasonId, seasonId))
		.get();
	const live = db
		.select({ at: seasonLive.computedAt })
		.from(seasonLive)
		.where(eq(seasonLive.seasonId, seasonId))
		.get();
	const stale = db
		.select({ n: sql<number>`count(*)` })
		.from(seasonParticipant)
		.leftJoin(user, eq(user.lichessId, seasonParticipant.userId))
		.where(
			and(
				eq(seasonParticipant.seasonId, seasonId),
				or(eq(seasonParticipant.status, 'pending'), eq(seasonParticipant.status, 'active')),
				or(
					sql`${user.lastProfileSyncAt} IS NULL`,
					lt(user.lastProfileSyncAt, now - PROFILE_MAX_AGE_MS)
				)
			)
		)
		.get();
	const openAppeals = db
		.select({ n: sql<number>`count(*)` })
		.from(appeal)
		.where(and(eq(appeal.seasonId, seasonId), eq(appeal.status, 'open')))
		.get();
	const openFlags = db
		.select({ n: sql<number>`count(*)` })
		.from(flagReport)
		.where(and(eq(flagReport.seasonId, seasonId), eq(flagReport.status, 'open')))
		.get();
	return {
		id: row.id,
		name: row.name,
		status,
		participants: counts(participantRows),
		tournaments: counts(tournamentRows),
		nextTransitions,
		freshness: {
			standingsComputedAt: standings?.at ?? null,
			liveComputedAt: live?.at ?? null,
			staleProfiles: stale?.n ?? 0
		},
		openAppeals: openAppeals?.n ?? 0,
		openFlagReports: openFlags?.n ?? 0
	};
}
