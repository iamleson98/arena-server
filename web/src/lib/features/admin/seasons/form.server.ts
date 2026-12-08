import type { SeasonFormValues } from '#lib/schemas/admin-season.js';
import { season } from '#lib/server/db/schema.js';
import {
	DEFAULT_TEMPLATES,
	effectiveConfig,
	templatesOf,
	type CreateInviteInput,
	type SeasonConfigPatch
} from '#lib/server/seasons/index.js';
import { DAY_MS, DEFAULT_SEASON_CONFIG, HOUR_MS } from '#lib/server/season/index.js';
import { ictLocalToUtcMs, utcMsToIctLocal } from '../format.js';

// The season form is plain fields (days, hours, minutes, ICT times); these map it to and from the
// stored config. Nothing here validates the rules of a season: `createSeason` / `updateSeason` do,
// and their issues are shown. Only what cannot be read at all (a list that is not numbers) is refused.

type SeasonRow = typeof season.$inferSelect;

const bandLines = (bands: readonly { key: string; min: number; max: number | null }[]): string =>
	bands.map((band) => `${band.key}, ${band.min}, ${band.max ?? ''}`.trimEnd()).join('\n');

const clockTime = (minute: number): string =>
	`${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** The form for a season already stored (edit): effective config, templates, ICT times. */
export function valuesFromSeason(row: SeasonRow): SeasonFormValues {
	const cfg = effectiveConfig(row);
	const templates = templatesOf(row);
	const arena = templates.arena;
	const swiss = templates.swiss;
	const arenaBase = DEFAULT_TEMPLATES.arena!;
	const swissBase = DEFAULT_TEMPLATES.swiss!;
	const days = new Set((arena ?? arenaBase).weekdays);
	return {
		name: row.name,
		perfs: row.perfs.join(', '),
		teamId: row.teamId,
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

		minAccountAgeDays: cfg.eligibility.minAccountAgeMs / DAY_MS,
		minRatedGames: cfg.eligibility.minRatedGames,
		requireRulesAccepted: cfg.eligibility.requireRulesAccepted,
		finalMonthRequired: cfg.finalMonthRequirement.required,
		finalMonthWindowDays: cfg.finalMonthRequirement.windowMs / DAY_MS,

		reviewHoldDays: cfg.reviewHoldDays,
		closingCapHours: cfg.closingCapMs / HOUR_MS,
		berserkable: row.config.berserkable === true,
		bands: bandLines(cfg.bands ?? DEFAULT_SEASON_CONFIG.bands!),

		arenaEnabled: arena !== null,
		arenaName: (arena ?? arenaBase).name,
		arenaDay0: days.has(0),
		arenaDay1: days.has(1),
		arenaDay2: days.has(2),
		arenaDay3: days.has(3),
		arenaDay4: days.has(4),
		arenaDay5: days.has(5),
		arenaDay6: days.has(6),
		arenaTime: clockTime((arena ?? arenaBase).startMinute),
		arenaMinutes: (arena ?? arenaBase).minutes,
		arenaClockMinutes: (arena ?? arenaBase).clock.limitSeconds / 60,
		arenaIncrement: (arena ?? arenaBase).clock.incrementSeconds,
		arenaRated: (arena ?? arenaBase).rated,
		arenaBerserkable: (arena ?? arenaBase).berserkable,

		swissEnabled: swiss !== null,
		swissName: (swiss ?? swissBase).name,
		swissWeekday: String((swiss ?? swissBase).weekday) as SeasonFormValues['swissWeekday'],
		swissTime: clockTime((swiss ?? swissBase).startMinute),
		swissStartsAt: utcMsToIctLocal((swiss ?? swissBase).startsAt),
		swissRounds: (swiss ?? swissBase).rounds,
		swissInterval: (swiss ?? swissBase).roundIntervalSeconds,
		swissClockMinutes: (swiss ?? swissBase).clock.limitSeconds / 60,
		swissIncrement: (swiss ?? swissBase).clock.incrementSeconds,
		swissRated: (swiss ?? swissBase).rated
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
		teamId: '',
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

function parseBands(text: string): { key: string; min: number; max: number | null }[] | null {
	const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
	const bands: { key: string; min: number; max: number | null }[] = [];
	for (const line of lines) {
		const [key, min, max] = line.split(/[,\s]+/).filter((part) => part !== '');
		const low = Number(min);
		const high = max === undefined || max === '' || max === '-' ? null : Number(max);
		if (!key || min === undefined || !Number.isFinite(low)) return null;
		if (high !== null && !Number.isFinite(high)) return null;
		bands.push({ key, min: low, max: high });
	}
	return bands.length > 0 ? bands : null;
}

const weekdaysOf = (v: SeasonFormValues): number[] =>
	[
		v.arenaDay0,
		v.arenaDay1,
		v.arenaDay2,
		v.arenaDay3,
		v.arenaDay4,
		v.arenaDay5,
		v.arenaDay6
	].flatMap((on, day) => (on ? [day] : []));

const minuteOf = (time: string): number => {
	const [hours, minutes] = time.split(':').map(Number);
	return (hours ?? 0) * 60 + (minutes ?? 0);
};

/** The config the form describes, as a patch over the defaults (or the stored config when editing). */
export function patchFromValues(v: SeasonFormValues): ParsedPatch {
	const pointsTable = numbers(v.pointsTable);
	if (!pointsTable) return { ok: false, field: 'pointsTable' };
	const bands = parseBands(v.bands);
	if (!bands) return { ok: false, field: 'bands' };
	const swissStartsAt = v.swissStartsAt === '' ? null : ictLocalToUtcMs(v.swissStartsAt);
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
			eligibility: {
				minAccountAgeMs: Math.round(v.minAccountAgeDays * DAY_MS),
				minRatedGames: v.minRatedGames,
				requireRulesAccepted: v.requireRulesAccepted
			},
			finalMonthRequirement: {
				required: v.finalMonthRequired,
				windowMs: Math.round(v.finalMonthWindowDays * DAY_MS)
			},
			reviewHoldDays: v.reviewHoldDays,
			closingCapMs: Math.round(v.closingCapHours * HOUR_MS),
			bands,
			berserkable: v.berserkable,
			templates: {
				arena: v.arenaEnabled
					? {
							name: v.arenaName,
							weekdays: weekdaysOf(v),
							startMinute: minuteOf(v.arenaTime),
							minutes: v.arenaMinutes,
							clock: {
								limitSeconds: Math.round(v.arenaClockMinutes * 60),
								incrementSeconds: v.arenaIncrement
							},
							rated: v.arenaRated,
							berserkable: v.arenaBerserkable
						}
					: null,
				swiss: v.swissEnabled
					? {
							name: v.swissName,
							weekday: Number(v.swissWeekday),
							startMinute: minuteOf(v.swissTime),
							startsAt: swissStartsAt,
							rounds: v.swissRounds,
							roundIntervalSeconds: v.swissInterval,
							clock: {
								limitSeconds: Math.round(v.swissClockMinutes * 60),
								incrementSeconds: v.swissIncrement
							},
							rated: v.swissRated
						}
					: null
			}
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
