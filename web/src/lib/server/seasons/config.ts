import { z } from 'zod';
import { resolveSeasonConfig } from '../organizer/plan.ts';
import {
	DEFAULT_SEASON_CONFIG,
	validateConfig,
	type Registration,
	type SeasonConfig
} from '../season/index.ts';

// Season configuration as the admin edits it: a strict patch over the defaults, stored as the full
// merged object (a later change of the defaults never alters a running season).

const Clock = z.strictObject({
	limitSeconds: z.number().int().min(0).max(10_800),
	incrementSeconds: z.number().int().min(0).max(180)
});

/** Weekly arenas: ICT weekdays (0 = Sunday) at `startMinute` minutes after ICT midnight. */
export const ArenaTemplate = z.strictObject({
	// "<name> dd/mm" must fit the 30 characters Lichess allows.
	name: z.string().trim().min(2).max(24),
	weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
	startMinute: z.number().int().min(0).max(1439),
	minutes: z.number().int().min(20).max(720),
	clock: Clock,
	rated: z.boolean(),
	berserkable: z.boolean()
});
export type ArenaTemplate = z.infer<typeof ArenaTemplate>;

/** The final swiss: `startsAt` pins it, otherwise the last matching weekday that ends by `ends_at`. */
export const SwissTemplate = z.strictObject({
	name: z.string().trim().min(2).max(24),
	weekday: z.number().int().min(0).max(6),
	startMinute: z.number().int().min(0).max(1439),
	startsAt: z.number().int().nullable(),
	rounds: z.number().int().min(3).max(100),
	roundIntervalSeconds: z.number().int().min(-1).max(604_800),
	clock: Clock,
	rated: z.boolean()
});
export type SwissTemplate = z.infer<typeof SwissTemplate>;

export const ScheduleTemplates = z.strictObject({
	arena: ArenaTemplate.nullable(),
	swiss: SwissTemplate.nullable()
});
export type ScheduleTemplates = z.infer<typeof ScheduleTemplates>;

const WEDNESDAY = 3;
const SATURDAY = 6;

/** Wed and Sat 20:30 ICT, 90 minutes, 5+0, rated, berserk off; final swiss of 9 rounds 5+0. */
export const DEFAULT_TEMPLATES: ScheduleTemplates = {
	arena: {
		name: 'Blitz Arena',
		weekdays: [WEDNESDAY, SATURDAY],
		startMinute: 20 * 60 + 30,
		minutes: 90,
		clock: { limitSeconds: 300, incrementSeconds: 0 },
		rated: true,
		berserkable: false
	},
	swiss: {
		name: 'Season Final',
		weekday: SATURDAY,
		startMinute: 20 * 60 + 30,
		startsAt: null,
		rounds: 9,
		roundIntervalSeconds: 10,
		clock: { limitSeconds: 300, incrementSeconds: 0 },
		rated: true
	}
};

const Band = z.strictObject({
	key: z.string(),
	min: z.number(),
	max: z.number().nullable()
});

export const SeasonConfigPatch = z
	.strictObject({
		pointsTable: z.array(z.number()),
		participationPoints: z.number(),
		bestN: z.number(),
		fieldScaleK: z.number(),
		minField: z.number(),
		swissMultiplier: z.number(),
		arenaWeight: z.number(),
		weeklyCap: z.number(),
		weekOffsetMs: z.number(),
		minCountedTournaments: z.number(),
		finalMonthRequirement: z
			.strictObject({ required: z.boolean(), windowMs: z.number() })
			.partial(),
		eligibility: z
			.strictObject({
				minAccountAgeMs: z.number(),
				minRatedGames: z.number(),
				requireRulesAccepted: z.boolean()
			})
			.partial(),
		perfScope: z.array(z.string().regex(/^[A-Za-z0-9]{1,32}$/)),
		reviewHoldDays: z.number(),
		closingCapMs: z.number(),
		bands: z.array(Band),
		berserkable: z.boolean(),
		templates: ScheduleTemplates
	})
	.partial();
export type SeasonConfigPatch = z.infer<typeof SeasonConfigPatch>;

export type StoredConfig = Record<string, unknown>;

export type ConfigResult =
	{ ok: true; stored: StoredConfig; resolved: SeasonConfig } | { ok: false; issues: string[] };

const NESTED = ['eligibility', 'finalMonthRequirement'] as const;

/** The defaults as stored: `registration` is a column, and an empty scope means the season's perfs. */
function storedDefaults(): StoredConfig {
	const { registration: _registration, perfScope: _perfScope, ...rest } = DEFAULT_SEASON_CONFIG;
	return { ...rest, berserkable: false, templates: DEFAULT_TEMPLATES };
}

/**
 * Validates `patch` and merges it over `base` (the stored config; defaults when absent). Structural
 * problems (unknown key, wrong type) and the season module's own rules (`validateConfig`) are
 * both reported as readable issues; nothing throws.
 */
export function mergeConfig(base: StoredConfig | null, patch: unknown): ConfigResult {
	const parsed = SeasonConfigPatch.safeParse(patch ?? {});
	if (!parsed.success) {
		return {
			ok: false,
			issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`)
		};
	}
	const start: StoredConfig = base ?? storedDefaults();
	const stored: StoredConfig = { ...start, ...parsed.data };
	for (const key of NESTED) {
		const current = start[key];
		stored[key] = {
			...(current && typeof current === 'object' ? current : {}),
			...(parsed.data[key] ?? {})
		};
	}
	const resolved = resolveSeasonConfig(stored);
	const issues = validateConfig(resolved).map((e) => e.message);
	return issues.length > 0 ? { ok: false, issues } : { ok: true, stored, resolved };
}

interface ConfigRow {
	config: Record<string, unknown>;
	perfs: readonly string[];
	registration: string;
}

/** What scoring, eligibility and planning use: the stored config over the defaults, the season's own perfs and mode. */
export function effectiveConfig(row: ConfigRow): SeasonConfig {
	const resolved = resolveSeasonConfig({ perfScope: row.perfs, ...row.config });
	return { ...resolved, registration: row.registration as Registration };
}

/** The tournament templates of a season (the defaults when the stored ones are missing or invalid). */
export function templatesOf(row: Pick<ConfigRow, 'config'>): ScheduleTemplates {
	const parsed = ScheduleTemplates.safeParse(row.config.templates);
	return parsed.success ? parsed.data : DEFAULT_TEMPLATES;
}
