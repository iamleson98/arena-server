import { desc, lte } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { rulesVersion } from '../db/schema.ts';
import { versionNumber } from '../participation/rules.ts';
import { championSeasons } from './ranking.ts';
import type { ChampionsModel, RulesModel, RulesView } from './types.ts';

const viewOf = (row: typeof rulesVersion.$inferSelect): RulesView => ({
	version: row.version,
	textVi: row.textVi,
	textEn: row.textEn,
	changelog: row.changelog,
	effectiveAt: row.effectiveAt,
	material: row.material
});

/** The Official Rules: the version in force (or a past one by name) and the changelog of all of them. */
export function getRules(db: Db, version?: string, now: number = Date.now()): RulesModel {
	const effective = db
		.select()
		.from(rulesVersion)
		.where(lte(rulesVersion.effectiveAt, now))
		.orderBy(desc(rulesVersion.effectiveAt))
		.all()
		.sort(
			(a, b) =>
				b.effectiveAt - a.effectiveAt || versionNumber(b.version) - versionNumber(a.version)
		);
	const current = effective[0] ?? null;
	const selected =
		version === undefined ? current : (effective.find((r) => r.version === version) ?? null);
	return {
		serverNow: now,
		current: current ? viewOf(current) : null,
		selected: selected ? viewOf(selected) : null,
		versions: effective.map((r) => ({
			version: r.version,
			effectiveAt: r.effectiveAt,
			material: r.material,
			changelog: r.changelog
		}))
	};
}

/** Podiums of every final season, newest first. */
export function getChampions(db: Db, now: number = Date.now()): ChampionsModel {
	return { serverNow: now, seasons: championSeasons(db) };
}
