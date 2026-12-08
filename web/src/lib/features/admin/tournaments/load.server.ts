import { adminTournaments } from '#lib/server/portal/index.js';
import { db } from '#lib/server/db/index.js';
import { organizerContext } from '#lib/server/organizer/context.js';
import { openAdmin, pageLang, selectedSeason, type AdminEvent } from '../seasons/common.server.js';

/** `/admin/tournaments`: the mirror with the organizer's intent behind each tournament. */
export function tournamentsLoad(event: AdminEvent) {
	openAdmin(event);
	const now = Date.now();
	const { seasons, selected } = selectedSeason(event.url);
	return {
		lang: pageLang(event),
		serverNow: now,
		seasons,
		season: selected ? { id: selected.id, name: selected.name, status: selected.status } : null,
		model: selected ? adminTournaments(db(), selected.id, now) : null,
		/** Whether this process can reach Lichess for the organizer (the engine's lane runs here). */
		organizerReady: organizerContext().ok
	};
}
