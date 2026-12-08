import type { Db } from '#lib/server/db/connection.js';
import type { AdminParticipantRow, AdminParticipantsModel } from '#lib/server/portal/index.js';
import { pageOf, pagingOf } from '#lib/server/portal/common.js';

export const PARTICIPANT_PAGE_SIZES = [25, 50, 100, 200] as const;
const MAX_PAGE_SIZE = 200;

export interface ParticipantsQuery {
	seasonId: string;
	status?: string;
	band?: string;
	/** Part of a username or Lichess id. */
	q?: string;
	page?: number;
	pageSize?: number;
}

type Raw = Omit<AdminParticipantRow, 'disabled' | 'tosViolation' | 'inTeam'> & {
	disabled: number;
	tosViolation: number;
	inTeam: number;
};

/**
 * The season's participants with the filters of the console (status, rating band, search), one page
 * at a time. The same rows `adminParticipants` gives, plus the band filter and pages of up to 200
 * (the CSV export is made from the loaded page).
 */
export function queryParticipants(
	db: Db,
	query: ParticipantsQuery,
	now: number
): AdminParticipantsModel {
	const window = pageOf(query.page, query.pageSize, 50, MAX_PAGE_SIZE);
	const q = (query.q ?? '').trim().toLowerCase().slice(0, 40);
	const params = {
		season: query.seasonId,
		status: query.status || null,
		band: query.band || null,
		q
	};
	const where = `sp.season_id = @season AND (@status IS NULL OR sp.status = @status)
		AND (@band IS NULL OR sp.band = @band)
		AND (@q = '' OR instr(lower(u.username), @q) > 0 OR instr(u.lichess_id, @q) > 0)`;
	const joins = `FROM season_participant sp
		JOIN user u ON u.lichess_id = sp.user_id
		JOIN season s ON s.id = sp.season_id`;
	const rows = db.$client
		.prepare(
			`SELECT sp.user_id AS userId, u.username, u.title, sp.status, sp.reason, sp.band,
			   sp.rating_at_join AS ratingAtJoin, sp.rating_peak90 AS ratingPeak90, sp.joined_at AS joinedAt,
			   sp.rules_version_accepted AS rulesVersionAccepted, sp.rules_accepted_at AS rulesAcceptedAt,
			   u.disabled, u.tos_violation AS tosViolation, u.last_profile_sync_at AS profileSyncedAt,
			   EXISTS (SELECT 1 FROM team_member tm WHERE tm.team_id = s.team_id AND tm.user_id = sp.user_id
			           AND tm.left_at IS NULL) AS inTeam,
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
		rows: rows.map((r) => ({
			...r,
			disabled: r.disabled === 1,
			tosViolation: r.tosViolation === 1,
			inTeam: r.inTeam === 1
		})),
		paging: pagingOf(window, total),
		counts
	};
}
