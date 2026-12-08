import type { SeasonFormValues } from '#lib/schemas/admin-season.js';
import { season } from '#lib/server/db/schema.js';
import {
	effectiveConfig,
	type CreateInviteInput,
	type SeasonConfigPatch
} from '#lib/server/seasons/index.js';
import { DAY_MS, HOUR_MS } from '#lib/server/season/index.js';
import { ictLocalToUtcMs, utcMsToIctLocal } from '../format.js';

// The season form is plain fields (days, hours, minutes, ICT times); these map it to and from the
// stored config. Nothing here validates the rules of a season: `createSeason` / `updateSeason` do,
// and their issues are shown. Only what cannot be read at all (a list that is not numbers) is refused.

type SeasonRow = typeof season.$inferSelect;

/** The form for a season already stored (edit): effective config, ICT times. */
export function valuesFromSeason(row: SeasonRow): SeasonFormValues {
	const cfg = effectiveConfig(row);
	return {
		name: row.name,
		perfs: row.perfs.join(', '),
		registration: row.registration as SeasonFormValues['registration'],
		rulesVersion: row.rulesVersion ?? '',
		startsAt: utcMsToIctLocal(row.startsAt),
		endsAt: utcMsToIctLocal(row.endsAt),

		pointsTable: cfg.pointsTable.join(', '),
		participationPoints: cfg.participationPoints,
		bestN: cfg.bestN,
		fieldScaleK: cfg.fieldScaleK,
		minField: cfg.minField,
		swissMultiplier: cfg.swissMultiplier,
		arenaWeight: cfg.arenaWeight,
		weeklyCap: cfg.weeklyCap,
		minCountedTournaments: cfg.minCountedTournaments,

		requireRulesAccepted: cfg.eligibility.requireRulesAccepted,
		finalMonthRequired: cfg.finalMonthRequirement.required,
		finalMonthWindowDays: cfg.finalMonthRequirement.windowMs / DAY_MS,

		reviewHoldDays: cfg.reviewHoldDays,
		closingCapHours: cfg.closingCapMs / HOUR_MS
	};
}

/**
 * The form of a season that does not exist yet: the defaults of the rules, a window of twelve weeks
 * starting tomorrow (ICT midnight).
 */
export function defaultValues(now: number, rulesVersion: string | null): SeasonFormValues {
	const ictMidnight = Math.floor((now + 7 * HOUR_MS) / DAY_MS) * DAY_MS - 7 * HOUR_MS;
	const starts = ictMidnight + DAY_MS;
	const shell = {
		id: '',
		name: '',
		perfs: ['blitz'],
		startsAt: starts,
		endsAt: starts + 84 * DAY_MS,
		status: 'scheduled',
		frozenAt: null,
		reviewEndsAt: null,
		config: {},
		rulesVersion,
		registration: 'open',
		standingsRev: 0,
		createdAt: now
	} satisfies SeasonRow;
	return valuesFromSeason(shell);
}

export type ParsedPatch = { ok: true; patch: SeasonConfigPatch } | { ok: false; field: string };

const numbers = (text: string): number[] | null => {
	const parts = text.split(/[,\s]+/).filter((part) => part !== '');
	const values = parts.map(Number);
	return parts.length > 0 && values.every(Number.isFinite) ? values : null;
};

/** The config the form describes, as a patch over the defaults (or the stored config when editing). */
export function patchFromValues(v: SeasonFormValues): ParsedPatch {
	const pointsTable = numbers(v.pointsTable);
	if (!pointsTable) return { ok: false, field: 'pointsTable' };
	return {
		ok: true,
		patch: {
			pointsTable,
			participationPoints: v.participationPoints,
			bestN: v.bestN,
			fieldScaleK: v.fieldScaleK,
			minField: v.minField,
			swissMultiplier: v.swissMultiplier,
			arenaWeight: v.arenaWeight,
			weeklyCap: v.weeklyCap,
			minCountedTournaments: v.minCountedTournaments,
			eligibility: { requireRulesAccepted: v.requireRulesAccepted },
			finalMonthRequirement: {
				required: v.finalMonthRequired,
				windowMs: Math.round(v.finalMonthWindowDays * DAY_MS)
			},
			reviewHoldDays: v.reviewHoldDays,
			closingCapMs: Math.round(v.closingCapHours * HOUR_MS)
		}
	};
}

export const perfsOf = (text: string): string[] =>
	text
		.split(/[,\s]+/)
		.map((perf) => perf.trim())
		.filter((perf) => perf !== '');

/** An invitation form's values as the service takes them (`expiresAt` read as an ICT time). */
export function inviteInput(
	seasonId: string,
	maxUses: number | undefined,
	expiresAt: string
): CreateInviteInput | null {
	const expires = expiresAt === '' ? null : ictLocalToUtcMs(expiresAt);
	if (expiresAt !== '' && expires === null) return null;
	return { seasonId, maxUses: maxUses ?? null, expiresAt: expires };
}
