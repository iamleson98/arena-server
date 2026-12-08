import { adminFlagReports } from '#lib/server/portal/index.js';
import { db } from '#lib/server/db/index.js';
import { evidenceAdmin, pageLang, type AdminEvent } from '../seasons/common.server.js';
import { season } from '#lib/server/db/schema.js';
import { sql } from 'drizzle-orm';

const STATUSES = ['open', 'confirmed', 'false_positive'];

/** `/admin/flags` (evidence: fair-play marks): the flag reports of the sync, open ones first by default, any season. */
export function flagsLoad(event: AdminEvent) {
	evidenceAdmin(event);
	const now = Date.now();
	const params = event.url.searchParams;
	const status = params.get('status') ?? 'open';
	const seasonId = params.get('season') ?? '';
	const page = Number(params.get('page'));
	return {
		lang: pageLang(event),
		serverNow: now,
		status,
		seasonId,
		seasons: db()
			.select({ id: season.id, name: season.name, status: season.status })
			.from(season)
			.orderBy(sql`${season.startsAt} DESC`, season.id)
			.all(),
		model: adminFlagReports(
			db(),
			{
				status: STATUSES.includes(status) ? status : undefined,
				seasonId: seasonId === '' || seasonId.length > 64 ? undefined : seasonId,
				page: Number.isInteger(page) && page > 0 ? page : undefined
			},
			now
		)
	};
}
