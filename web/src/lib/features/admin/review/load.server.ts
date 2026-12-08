import { and, eq, inArray } from 'drizzle-orm';
import { actorUserId } from '#lib/server/db/ids.js';
import { db } from '#lib/server/db/index.js';
import {
	podiumWatch,
	season,
	seasonParticipant,
	seasonStanding,
	trophy,
	user
} from '#lib/server/db/schema.js';
import { adminFinalistReport } from '#lib/server/portal/index.js';
import { getSeasonOverview } from '#lib/server/seasons/index.js';
import { finalisePreview } from '#lib/server/standings/index.js';
import {
	evidenceAdmin,
	notFound,
	openAdmin,
	pageLang,
	type AdminEvent
} from '../seasons/common.server.js';
import type { HistoryEntry, PodiumNames, Suggestion, TrophyRow, WatchRow } from './model.js';

const HISTORY_ACTIONS = [
	'podium.provisional_changed',
	'season.tie_decision',
	'season.disqualify',
	'season.reinstate',
	'season.finalise',
	'trophy.revoke',
	'trophy.award'
];

interface AuditRow {
	seq: number;
	at: number;
	actor: string;
	action: string;
	target: string | null;
	payload: string;
}

function history(seasonId: string): HistoryEntry[] {
	const marks = HISTORY_ACTIONS.map(() => '?').join(',');
	const rows = db()
		.$client.prepare(
			`SELECT seq, at, actor, action, target, payload FROM audit_log
			 WHERE action IN (${marks}) AND (target = ? OR json_extract(payload, '$.seasonId') = ?)
			 ORDER BY seq DESC LIMIT 60`
		)
		.all(...HISTORY_ACTIONS, seasonId, seasonId) as AuditRow[];
	return rows.map((row) => {
		const payload = JSON.parse(row.payload) as {
			from?: PodiumNames | null;
			to?: PodiumNames | null;
			reason?: unknown;
			note?: unknown;
		};
		const reason = typeof payload.reason === 'string' ? payload.reason : payload.note;
		return {
			seq: row.seq,
			at: row.at,
			actor: row.actor,
			action: row.action,
			target: row.target,
			targetUserId: row.target === null ? null : actorUserId(row.target),
			from: payload.from ?? null,
			to: payload.to ?? null,
			reason: typeof reason === 'string' ? reason : null
		};
	});
}

/** How many different players each finalist met in the season's portal tournaments. */
function distinctOpponents(seasonId: string, finalists: number[]): Record<number, number> {
	if (finalists.length === 0) return {};
	const marks = finalists.map(() => '?').join(',');
	const rows = db()
		.$client.prepare(
			`SELECT me AS userId, count(DISTINCT other) AS n FROM (
			   SELECT g.white_id AS me, g.black_id AS other FROM tournament_game g
			     JOIN tournament t ON t.id = g.tournament_id
			     WHERE t.season_id = ? AND t.created_by_portal = 1
			   UNION ALL
			   SELECT g.black_id, g.white_id FROM tournament_game g
			     JOIN tournament t ON t.id = g.tournament_id
			     WHERE t.season_id = ? AND t.created_by_portal = 1
			 ) WHERE me IN (${marks}) GROUP BY me`
		)
		.all(seasonId, seasonId, ...finalists.map(String)) as { userId: string; n: number }[];
	// the game mirror keeps player ids as text
	return Object.fromEntries(rows.map((row) => [Number(row.userId), row.n]));
}

/** `/admin/review`: the seasons, each with a link to its review (the page itself is evidence). */
export function reviewIndexLoad(event: AdminEvent) {
	openAdmin(event);
	const rows = db()
		.select({
			id: season.id,
			name: season.name,
			status: season.status,
			reviewEndsAt: season.reviewEndsAt
		})
		.from(season)
		.orderBy(season.startsAt)
		.all()
		.reverse();
	return { lang: pageLang(event), serverNow: Date.now(), seasons: rows };
}

/**
 * `/admin/review/[seasonId]`: EVIDENCE. The provisional podium and what moved it, the finalist
 * report, the finalise checklist, ties, and (after final) the trophies with the revoke and
 * re-award controls. Needs a fresh step-up even to read.
 */
export function reviewLoad(event: AdminEvent & { params: { seasonId: string } }) {
	evidenceAdmin(event);
	const now = Date.now();
	const seasonId = event.params.seasonId;
	const row = db().select().from(season).where(eq(season.id, seasonId)).get();
	if (!row) notFound();
	const preview = finalisePreview(db(), seasonId, now);
	const report = adminFinalistReport(db(), seasonId, now);
	const trophies: TrophyRow[] = db()
		.select()
		.from(trophy)
		.where(eq(trophy.seasonId, seasonId))
		.orderBy(trophy.rank, trophy.awardedAt)
		.all()
		.map((t) => ({
			id: t.id,
			userId: t.userId,
			rank: t.rank,
			shared: t.shared,
			awardedAt: t.awardedAt,
			revokedAt: t.revokedAt,
			reason: t.reason
		}));
	const watch: WatchRow[] = db()
		.select()
		.from(podiumWatch)
		.where(eq(podiumWatch.seasonId, seasonId))
		.all()
		.map((w) => ({
			userId: w.userId,
			rank: w.rank,
			nextCheckAt: w.nextCheckAt,
			watchUntil: w.watchUntil,
			flags: Object.entries(w.lastFlagState ?? {}).flatMap(([flag, on]) => (on ? [flag] : []))
		}));
	const holders = new Set(trophies.filter((t) => t.revokedAt === null).map((t) => t.userId));
	const vacated = [...new Set(trophies.filter((t) => t.revokedAt !== null).map((t) => t.rank))]
		.filter((rank) => !trophies.some((t) => t.rank === rank && t.revokedAt === null))
		.sort();
	// The next ranked players who hold no trophy: a suggestion only, eligibility is the owner's check.
	// who may be awarded: an active participant whose account is not disabled (the service insists too)
	const eligible = new Set(
		db()
			.select({ id: seasonParticipant.userId })
			.from(seasonParticipant)
			.innerJoin(user, eq(user.id, seasonParticipant.userId))
			.where(
				and(
					eq(seasonParticipant.seasonId, seasonId),
					eq(seasonParticipant.status, 'active'),
					eq(user.disabled, false)
				)
			)
			.all()
			.map((p) => p.id)
	);
	const candidates = db()
		.select({ userId: seasonStanding.userId, rank: seasonStanding.rank })
		.from(seasonStanding)
		.where(eq(seasonStanding.seasonId, seasonId))
		.orderBy(seasonStanding.rank)
		.limit(60)
		.all()
		.filter((c) => !holders.has(c.userId) && eligible.has(c.userId));
	// somebody whose trophy was revoked is not a suggestion for another place
	const removed = new Set(trophies.filter((t) => t.revokedAt !== null).map((t) => t.userId));
	const suggestions: Suggestion[] = vacated.flatMap((rank) => {
		const first = candidates.find((c) => !removed.has(c.userId));
		return first ? [{ rank, userId: first.userId, standingRank: first.rank }] : [];
	});
	const opponents = report
		? distinctOpponents(
				seasonId,
				report.finalists.map((f) => f.userId)
			)
		: {};
	const entries = history(seasonId);
	const ids = new Set<number>([
		...trophies.map((t) => t.userId),
		...watch.map((w) => w.userId),
		...candidates.map((c) => c.userId),
		...(preview.kind === 'ok'
			? [
					...preview.preview.podium.places.map((p) => p.userId),
					...preview.preview.podium.ties.flatMap((t) => t.userIds)
				]
			: []),
		...entries.flatMap((e) => [
			...(e.targetUserId === null ? [] : [e.targetUserId]),
			...[e.from, e.to].flatMap((p) =>
				p ? [...p.places.map((x) => x.userId), ...p.ties.flatMap((t) => t.userIds)] : []
			)
		]),
		...(report
			? [
					...report.finalists.flatMap((f) => [
						f.userId,
						...f.stats.repeatedOpponents.map((o) => o.opponentId),
						...f.stats.shortWins.map((s) => s.loserId)
					]),
					...report.commonOpponents.flatMap((c) => [c.a, c.b, ...c.opponentIds]),
					...report.sessionOverlaps.flatMap((o) => [o.a, o.b])
				]
			: [])
	]);
	const names = Object.fromEntries(
		ids.size === 0
			? []
			: db()
					.select({ id: user.id, name: user.displayName })
					.from(user)
					.where(inArray(user.id, [...ids]))
					.all()
					.map((u) => [u.id, u.name])
	);
	return {
		lang: pageLang(event),
		serverNow: now,
		season: {
			id: row.id,
			name: row.name,
			status: row.status,
			frozenAt: row.frozenAt,
			reviewEndsAt: row.reviewEndsAt
		},
		overview: getSeasonOverview(db(), seasonId),
		preview,
		report,
		opponents,
		history: entries,
		trophies,
		watch,
		suggestions,
		candidates: candidates.slice(0, 20),
		names: names as Record<number, string>
	};
}
