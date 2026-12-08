import { nameKey } from '#lib/server/auth/names.js';
import type { Db } from '#lib/server/db/connection.js';
import type { AdminParticipantRow, AdminParticipantsModel } from '#lib/server/portal/index.js';
import { pageOf, pagingOf } from '#lib/server/portal/common.js';

export const PARTICIPANT_PAGE_SIZES = [25, 50, 100, 200] as const;
const MAX_PAGE_SIZE = 200;

export interface ParticipantsQuery {
	seasonId: string;
	status?: string;
	/** Part of a display name (matched on its name key). */
	q?: string;
	page?: number;
	pageSize?: number;
}

type Raw = Omit<AdminParticipantRow, 'disabled'> & { disabled: number };

/**
 * The season's participants with the filters of the console (status, search), one page at a time.
 * The same rows `adminParticipants` gives, with pages of up to 200 (the CSV export is made from the
 * loaded page).
 */
export function queryParticipants(
	db: Db,
	query: ParticipantsQuery,
	now: number
): AdminParticipantsModel {
	const window = pageOf(query.page, query.pageSize, 50, MAX_PAGE_SIZE);
	const q = nameKey((query.q ?? '').trim()).slice(0, 40);
	const params = {
		season: query.seasonId,
		status: query.status || null,
		q
	};
	const where = `sp.season_id = @season AND (@status IS NULL OR sp.status = @status)
		AND (@q = '' OR instr(u.name_key, @q) > 0)`;
	const joins = `FROM season_participant sp JOIN user u ON u.id = sp.user_id`;
	const rows = db.$client
		.prepare(
			`SELECT sp.user_id AS userId, u.display_name AS name, sp.status, sp.reason, sp.joined_at AS joinedAt,
			   sp.rules_version_accepted AS rulesVersionAccepted, sp.rules_accepted_at AS rulesAcceptedAt,
			   u.disabled,
			   (SELECT rank FROM season_standing st WHERE st.season_id = sp.season_id AND st.user_id = sp.user_id) AS rank,
			   (SELECT points FROM season_standing st WHERE st.season_id = sp.season_id AND st.user_id = sp.user_id) AS points,
			   (SELECT count(*) FROM flag_report f WHERE f.season_id = sp.season_id AND f.user_id = sp.user_id
			           AND f.status = 'open') AS openFlagReports
			 ${joins} WHERE ${where}
			 ORDER BY sp.joined_at, sp.user_id LIMIT @limit OFFSET @offset`
		)
		.all({ ...params, limit: window.pageSize, offset: window.offset }) as Raw[];
	const total = (
		db.$client.prepare(`SELECT count(*) AS n ${joins} WHERE ${where}`).get(params) as {
			n: number;
		}
	).n;
	const counts = Object.fromEntries(
		(
			db.$client
				.prepare(
					'SELECT status, count(*) AS n FROM season_participant WHERE season_id = ? GROUP BY status'
				)
				.all(query.seasonId) as { status: string; n: number }[]
		).map((r) => [r.status, r.n])
	);
	return {
		serverNow: now,
		seasonId: query.seasonId,
		rows: rows.map((r) => ({ ...r, disabled: r.disabled === 1 })),
		paging: pagingOf(window, total),
		counts
	};
}
