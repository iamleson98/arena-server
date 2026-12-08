import { effectiveConfig } from '#lib/server/seasons/index.js';
import { DEFAULT_BANDS } from '#lib/server/season/index.js';
import { db } from '#lib/server/db/index.js';
import {
	evidenceAdmin,
	pageLang,
	selectedSeason,
	type AdminEvent
} from '../seasons/common.server.js';
import { queryParticipants } from './query.server.js';

const intParam = (url: URL, name: string): number | undefined => {
	const value = Number(url.searchParams.get(name));
	return Number.isInteger(value) && value > 0 ? value : undefined;
};

/** `/admin/participants` (evidence: who is flagged, removed or disqualified): the season's participants, filtered and paged. */
export function participantsLoad(event: AdminEvent) {
	evidenceAdmin(event);
	const now = Date.now();
	const { seasons, selected } = selectedSeason(event.url);
	const lang = pageLang(event);
	const params = event.url.searchParams;
	const filters = {
		status: params.get('status') ?? '',
		band: params.get('band') ?? '',
		q: (params.get('q') ?? '').slice(0, 40)
	};
	if (!selected) {
		return { lang, serverNow: now, seasons, season: null, model: null, filters, bands: [] };
	}
	const config = effectiveConfig(selected);
	return {
		lang,
		serverNow: now,
		seasons,
		season: {
			id: selected.id,
			name: selected.name,
			status: selected.status,
			registration: selected.registration,
			/** Standings frozen for review: removal becomes disqualification, reinstating needs a code. */
			frozen: selected.frozenAt !== null && selected.status !== 'final'
		},
		filters,
		bands: (config.bands ?? DEFAULT_BANDS).map((band) => band.key),
		model: queryParticipants(
			db(),
			{
				seasonId: selected.id,
				...filters,
				page: intParam(event.url, 'page'),
				pageSize: intParam(event.url, 'size')
			},
			now
		)
	};
}
