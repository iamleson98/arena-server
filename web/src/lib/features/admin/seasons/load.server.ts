import { desc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { rulesVersion, season } from '#lib/server/db/schema.js';
import { getCurrentRules } from '#lib/server/participation/index.js';
import { getSeasonOverview, listInvites, listSeasons } from '#lib/server/seasons/index.js';
import { notFound, openAdmin, pageLang, type AdminEvent } from './common.server.js';
import { defaultValues, valuesFromSeason } from './form.server.js';
import { plannerView } from './schedule.server.js';

const rulesVersions = () =>
	db()
		.select({ version: rulesVersion.version })
		.from(rulesVersion)
		.orderBy(desc(rulesVersion.effectiveAt))
		.all()
		.map((r) => r.version);

/** `/admin/seasons`: every season with its next automatic step. */
export function listLoad(event: AdminEvent) {
	openAdmin(event);
	const now = Date.now();
	return {
		lang: pageLang(event),
		serverNow: now,
		seasons: listSeasons(db()).map((s) => {
			const overview = getSeasonOverview(db(), s.id, now);
			return {
				...s,
				next: overview?.nextTransitions[0] ?? null,
				participants: overview?.participants ?? {},
				tournaments: overview?.tournaments ?? {}
			};
		})
	};
}

/** `/admin/seasons/new`: the form with the rules' defaults. */
export function newLoad(event: AdminEvent) {
	openAdmin(event);
	const now = Date.now();
	const current = getCurrentRules(db(), now)?.version ?? null;
	return {
		lang: pageLang(event),
		serverNow: now,
		values: defaultValues(now, current),
		rulesVersions: rulesVersions(),
		currentRules: current
	};
}

/** `/admin/seasons/[id]`: overview, the editable form, the schedule planner and the invitations. */
export function detailLoad(event: AdminEvent & { params: { id: string } }) {
	openAdmin(event);
	const now = Date.now();
	const row = db().select().from(season).where(eq(season.id, event.params.id)).get();
	if (!row) notFound();
	const overview = getSeasonOverview(db(), event.params.id, now);
	return {
		lang: pageLang(event),
		serverNow: now,
		season: {
			id: row.id,
			name: row.name,
			status: row.status,
			startsAt: row.startsAt,
			endsAt: row.endsAt,
			registration: row.registration,
			teamId: row.teamId,
			rulesVersion: row.rulesVersion
		},
		overview,
		values: valuesFromSeason(row),
		rulesVersions: rulesVersions(),
		planner: plannerView(db(), row, now),
		invites: listInvites(db(), event.params.id, now)
	};
}
