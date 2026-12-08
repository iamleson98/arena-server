import { adminTournaments } from '#lib/server/portal/index.js';
import { db } from '#lib/server/db/index.js';
import { openAdmin, pageLang, selectedSeason, type AdminEvent } from '../seasons/common.server.js';

/** `/admin/tournaments`: the season's tournaments as the mirror holds them. */
export function tournamentsLoad(event: AdminEvent) {
	openAdmin(event);
	const now = Date.now();
	const { seasons, selected } = selectedSeason(event.url);
	return {
		lang: pageLang(event),
		seasons,
		season: selected ? { id: selected.id, name: selected.name, status: selected.status } : null,
		model: selected ? adminTournaments(db(), selected.id, now) : null
	};
}
