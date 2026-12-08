import { db } from '#lib/server/db/index.js';
import { listAppeals } from '#lib/server/participation/index.js';
import {
	evidenceAdmin,
	pageLang,
	selectedSeason,
	type AdminEvent
} from '../seasons/common.server.js';
import { appealContexts } from './context.server.js';

/** `/admin/appeals` (evidence: appellants' own words): a season's appeals by status, each with the context to decide on. */
export function appealsLoad(event: AdminEvent) {
	evidenceAdmin(event);
	const now = Date.now();
	const { seasons, selected } = selectedSeason(event.url);
	const status = event.url.searchParams.get('status') ?? '';
	return {
		lang: pageLang(event),
		serverNow: now,
		seasons,
		season: selected
			? {
					id: selected.id,
					name: selected.name,
					status: selected.status,
					reviewEndsAt: selected.reviewEndsAt,
					frozen: selected.frozenAt !== null && selected.status !== 'final'
				}
			: null,
		status,
		appeals: selected
			? appealContexts(
					db(),
					listAppeals(db(), selected.id, status === '' ? undefined : status)
				)
			: []
	};
}
