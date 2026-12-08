import type { PlannedRow } from '#lib/schemas/admin-season.js';
import type { Db } from '#lib/server/db/connection.js';
import type { season } from '#lib/server/db/schema.js';
import {
	ALLOW_LIST_MAX,
	QUOTA_PUBLIC_PER_DAY,
	estimatedGameMs,
	planTournament,
	type PlanError,
	type PlanResult,
	type TournamentSpec
} from '#lib/server/organizer/index.js';
import {
	activeAllowList,
	loadSeason,
	scheduledStartsAt,
	usedQuota
} from '#lib/server/organizer/store.js';
import { closingCapAt, plannedEnd, weekIndex, type SeasonState } from '#lib/server/season/index.js';
import {
	effectiveConfig,
	planSeasonSchedule,
	templatesOf,
	type SkipReason
} from '#lib/server/seasons/index.js';

// The schedule planner's view: `planSeasonSchedule` output as dated rows, and a dry run that asks
// the organizer's own validation (`planTournament`, pure) what creating them would do.

export interface PlannerRow extends PlannedRow {
	/** Stable per row: kind and start (the planner never plans two of a kind at one time). */
	key: string;
	createOnDay: string;
	/** Scheduled end (UTC ms) from the format; null when the inputs are unusable. */
	endsAt: number | null;
}

export interface PlannerSkip {
	name: string;
	startsAt: number | null;
	reason: SkipReason;
}

export interface RowCheck {
	key: string;
	errors: PlanError[];
}

export interface DryRun {
	checks: RowCheck[];
	/** Tournaments per week (existing and the accepted rows) against the weekly cap. */
	weeks: { week: number; startsAt: number; count: number; cap: number }[];
	closing: { mustEndAt: number; latestEndAt: number | null; ok: boolean };
	quota: { usedToday: number; perDay: number; rows: number; days: number };
	accepted: number;
}

export interface PlannerView {
	creatable: boolean;
	rows: PlannerRow[];
	skipped: PlannerSkip[];
	dryRun: DryRun;
}

export const rowKey = (kind: string, startsAt: number): string => `${kind}:${startsAt}`;

/** What `createSeasonTournament` takes for a planner row. */
export function specOfRow(row: PlannedRow): TournamentSpec {
	const common = {
		name: row.name,
		clock: { limitSeconds: row.limitSeconds, incrementSeconds: row.incrementSeconds },
		startsAt: row.startsAt,
		rated: row.rated,
		prizeDeciding: row.prizeDeciding
	};
	return row.kind === 'arena'
		? {
				...common,
				kind: 'arena',
				minutes: row.minutes ?? 0,
				berserkable: row.berserkable ?? false
			}
		: {
				...common,
				kind: 'swiss',
				rounds: row.rounds ?? 0,
				roundIntervalSeconds: row.roundIntervalSeconds ?? 0
			};
}

const rowOf = (spec: TournamentSpec, createOnDay: string): PlannerRow => {
	const end = plannedEnd(
		spec.kind === 'arena'
			? { kind: 'arena', startsAt: spec.startsAt, minutes: spec.minutes }
			: {
					kind: 'swiss',
					startsAt: spec.startsAt,
					rounds: spec.rounds,
					estimatedGameMs: spec.estimatedGameMs ?? estimatedGameMs(spec.clock),
					roundIntervalMs: Math.max(0, spec.roundIntervalSeconds) * 1000
				}
	);
	return {
		key: rowKey(spec.kind, spec.startsAt),
		kind: spec.kind,
		name: spec.name,
		startsAt: spec.startsAt,
		...(spec.kind === 'arena'
			? { minutes: spec.minutes, berserkable: spec.berserkable ?? false }
			: { rounds: spec.rounds, roundIntervalSeconds: spec.roundIntervalSeconds }),
		limitSeconds: spec.clock.limitSeconds,
		incrementSeconds: spec.clock.incrementSeconds,
		rated: spec.rated ?? true,
		prizeDeciding: spec.prizeDeciding ?? false,
		createOnDay,
		endsAt: end
	};
};

type SeasonRow = typeof season.$inferSelect;

/**
 * Checks rows the way creating them would, in order: each accepted row counts against the weekly
 * cap and the daily Lichess quota of the ones after it. Reads only; nothing is sent or written.
 */
export function dryRun(db: Db, row: SeasonRow, rows: readonly PlannedRow[], now: number): DryRun {
	const record = loadSeason(db, row.id);
	const cfg = effectiveConfig(row);
	const existing = scheduledStartsAt(db, row.id);
	const quota = usedQuota(db, now);
	const allowList = activeAllowList(db, row.id);
	const accepted: number[] = [];
	const checks: RowCheck[] = [];
	let latestEndAt: number | null = null;
	for (const planned of rows) {
		const spec = specOfRow(planned);
		const result: PlanResult = record
			? planTournament({
					season: record,
					spec,
					now,
					scheduledStartsAt: [...existing, ...accepted],
					quota: { public: quota.public + accepted.length, private: quota.private },
					allowList,
					allowListMax: ALLOW_LIST_MAX
				})
			: ({ ok: false, errors: ['unknown_season'] } satisfies PlanResult);
		const key = rowKey(planned.kind, planned.startsAt);
		checks.push({ key, errors: result.ok ? [] : result.errors });
		if (result.ok) {
			accepted.push(planned.startsAt);
			const end = rowOf(spec, '').endsAt;
			if (end !== null && (latestEndAt === null || end > latestEndAt)) latestEndAt = end;
		}
	}
	const perWeek = new Map<number, { startsAt: number; count: number }>();
	for (const startsAt of [...existing, ...accepted]) {
		const week = weekIndex(startsAt, cfg.weekOffsetMs);
		const entry = perWeek.get(week) ?? { startsAt, count: 0 };
		perWeek.set(week, { startsAt: Math.min(entry.startsAt, startsAt), count: entry.count + 1 });
	}
	const mustEndAt = closingCapAt(row, cfg.closingCapMs);
	return {
		checks,
		weeks: [...perWeek.entries()]
			.sort(([a], [b]) => a - b)
			.map(([week, entry]) => ({
				week,
				startsAt: entry.startsAt,
				count: entry.count,
				cap: cfg.weeklyCap
			})),
		closing: {
			mustEndAt,
			latestEndAt,
			ok: latestEndAt === null || latestEndAt <= mustEndAt
		},
		quota: {
			usedToday: quota.public,
			perDay: QUOTA_PUBLIC_PER_DAY,
			rows: accepted.length,
			days: Math.ceil((quota.public + accepted.length) / QUOTA_PUBLIC_PER_DAY)
		},
		accepted: accepted.length
	};
}

/** The planner's rows for a season that can still take tournaments, with the dry run of all of them. */
export function plannerView(db: Db, row: SeasonRow, now: number): PlannerView {
	const status = row.status as SeasonState;
	const creatable = status === 'scheduled' || status === 'live';
	const plan = planSeasonSchedule(
		{
			status,
			startsAt: row.startsAt,
			endsAt: row.endsAt,
			config: effectiveConfig(row),
			existingStartsAt: scheduledStartsAt(db, row.id),
			createdToday: usedQuota(db, now).public
		},
		templatesOf(row),
		now
	);
	const rows = creatable ? plan.plans.map((p) => rowOf(p.spec, p.createOnDay)) : [];
	return {
		creatable,
		rows,
		skipped: plan.skipped.map((s) => ({
			name: s.name,
			startsAt: s.startsAt,
			reason: s.reason
		})),
		dryRun: dryRun(db, row, rows, now)
	};
}
