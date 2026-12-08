import { z } from 'zod';
import {
	DEFAULT_SEASON_CONFIG,
	validateConfig,
	type Registration,
	type SeasonConfig
} from '../season/index.ts';

// Season configuration as the admin edits it: a strict patch over the defaults, stored as the full
// merged object (a later change of the defaults never alters a running season).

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
		eligibility: z.strictObject({ requireRulesAccepted: z.boolean() }).partial(),
		perfScope: z.array(z.string().regex(/^[A-Za-z0-9]{1,32}$/)),
		reviewHoldDays: z.number(),
		closingCapMs: z.number()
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
	return rest;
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

/** The stored config over the defaults; the nested objects are merged key by key. */
function resolveSeasonConfig(raw: Record<string, unknown>): SeasonConfig {
	const d = DEFAULT_SEASON_CONFIG;
	const nested = <T extends object>(key: string, base: T): T => {
		const value = raw[key];
		return value && typeof value === 'object' ? { ...base, ...(value as Partial<T>) } : base;
	};
	return {
		...d,
		...(raw as Partial<SeasonConfig>),
		eligibility: nested('eligibility', d.eligibility),
		finalMonthRequirement: nested('finalMonthRequirement', d.finalMonthRequirement)
	};
}

interface ConfigRow {
	config: Record<string, unknown>;
	perfs: readonly string[];
	registration: string;
}

/** What scoring and eligibility use: the stored config over the defaults, the season's own perfs and mode. */
export function effectiveConfig(row: ConfigRow): SeasonConfig {
	const resolved = resolveSeasonConfig({ perfScope: row.perfs, ...row.config });
	return { ...resolved, registration: row.registration as Registration };
}
