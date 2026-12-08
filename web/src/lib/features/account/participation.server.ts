import { and, eq, lte } from 'drizzle-orm';
import type { Db } from '#lib/server/db/connection.js';
import { flagReport, seasonStanding, user as userTable } from '#lib/server/db/schema.js';
import {
	APPEAL_TOP_RANK,
	PROFILE_MAX_AGE_MS,
	getCurrentRules,
	getMyParticipation,
	getMyAppeal
} from '#lib/server/participation/index.js';
import { getPlayer } from '#lib/server/portal/index.js';
import { pickSeason, seasonSummary } from '#lib/server/portal/common.js';
import { DAY_MS } from './time.js';
import { appealSeasonRow } from './seasons.server.js';
import { effectiveConfig } from '#lib/server/seasons/config.js';
import type {
	AppealState,
	CheckStatus,
	EligibilityItem,
	ParticipationView,
	SeasonBasics
} from './types.js';

const ratedGamesOf = (ratings: Record<string, unknown> | null): number | null => {
	const value = ratings?.ratedGames;
	return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
};

const atLeast = (have: number | null, need: number): CheckStatus =>
	have === null ? 'unknown' : have >= need ? 'pass' : 'fail';

/**
 * Everything the account UI needs about one signed-in player, read from the mirror only:
 * the season, their participation, the eligibility checklist and the appeal state. Never a
 * Lichess call and never a write, so it can be polled.
 */
type Profile = typeof userTable.$inferSelect;

/**
 * The appeal side of a player, about the season in REVIEW (not the one a new player would join): the
 * next season may already be open while the previous one's appeal window still runs.
 */
function appealState(
	db: Db,
	userId: string,
	now: number,
	profile: Profile
): Pick<
	ParticipationView,
	'appealSeason' | 'appealParticipant' | 'appealOpen' | 'appealDeadline' | 'appeal'
> {
	const row = appealSeasonRow(db, userId);
	if (!row) {
		return {
			appealSeason: null,
			appealParticipant: false,
			appealOpen: false,
			appealDeadline: null,
			appeal: null
		};
	}
	const mine = getMyParticipation(db, { seasonId: row.id, userId }, now);
	const flagged =
		profile.disabled ||
		profile.tosViolation ||
		db
			.select({ id: flagReport.id })
			.from(flagReport)
			.where(and(eq(flagReport.seasonId, row.id), eq(flagReport.userId, userId)))
			.get() !== undefined;
	const ranked =
		db
			.select({ rank: seasonStanding.rank })
			.from(seasonStanding)
			.where(
				and(
					eq(seasonStanding.seasonId, row.id),
					eq(seasonStanding.userId, userId),
					lte(seasonStanding.rank, APPEAL_TOP_RANK)
				)
			)
			.get() !== undefined;
	const entitled =
		mine !== null && (mine.status === 'dq' || mine.status === 'removed' || flagged || ranked);
	const windowOpen = row.reviewEndsAt !== null && now < row.reviewEndsAt;
	const latest = getMyAppeal(db, row.id, userId);
	const appeal: AppealState | null = latest
		? {
				id: latest.id,
				status: latest.status,
				deadlineAt: latest.deadlineAt,
				createdAt: latest.createdAt,
				decision: latest.decision,
				reply: latest.reply,
				text: latest.text
			}
		: null;
	return {
		appealSeason: { id: row.id, name: row.name, reviewEndsAt: row.reviewEndsAt },
		appealParticipant: mine !== null,
		appealOpen: windowOpen && entitled && appeal?.status !== 'open',
		appealDeadline: row.reviewEndsAt,
		appeal
	};
}

export function buildParticipationView(
	db: Db,
	userId: string,
	now: number
): ParticipationView | null {
	const profile = db.select().from(userTable).where(eq(userTable.lichessId, userId)).get();
	if (!profile) return null;
	const row = pickSeason(db);
	const rules = getCurrentRules(db, now);
	const base = {
		serverNow: now,
		authenticated: true as const,
		user: { lichessId: profile.lichessId, username: profile.username, title: profile.title },
		rulesVersion: rules?.version ?? null
	};
	if (!row) {
		return {
			...base,
			season: null,
			participation: null,
			profileFresh: false,
			eligibility: [],
			inviteRequired: false,
			...appealState(db, userId, now, profile),
			flagged: false,
			player: null
		};
	}

	const summary = seasonSummary(row);
	const season: SeasonBasics = {
		id: summary.id,
		name: summary.name,
		status: summary.status,
		registration: summary.registration,
		startsAt: summary.startsAt,
		endsAt: summary.endsAt,
		reviewEndsAt: summary.reviewEndsAt,
		joinable: summary.status === 'scheduled' || summary.status === 'live',
		teamUrl: `https://lichess.org/team/${encodeURIComponent(row.teamId)}`
	};
	const mine = getMyParticipation(db, { seasonId: row.id, userId }, now);
	const cfg = effectiveConfig(row);
	const profileFresh =
		profile.lastProfileSyncAt !== null && now - profile.lastProfileSyncAt <= PROFILE_MAX_AGE_MS;
	const flagged =
		profile.disabled ||
		profile.tosViolation ||
		db
			.select({ id: flagReport.id })
			.from(flagReport)
			.where(and(eq(flagReport.seasonId, row.id), eq(flagReport.userId, userId)))
			.get() !== undefined;

	const ageDays =
		profile.createdAtLichess === null
			? null
			: Math.max(0, Math.floor((now - profile.createdAtLichess) / DAY_MS));
	const games = ratedGamesOf(profile.ratings);
	const needDays = Math.ceil(cfg.eligibility.minAccountAgeMs / DAY_MS);
	const known = (status: CheckStatus): CheckStatus => (profileFresh ? status : 'unknown');
	const accepted = mine !== null && mine.rulesVersionAccepted !== null && !mine.needsReacceptance;
	const eligibility: EligibilityItem[] = [
		{
			key: 'accountAge',
			status: known(atLeast(ageDays, needDays)),
			need: needDays,
			have: ageDays
		},
		{
			key: 'ratedGames',
			status: known(atLeast(games, cfg.eligibility.minRatedGames)),
			need: cfg.eligibility.minRatedGames,
			have: games
		},
		{
			key: 'goodStanding',
			status: known(profile.disabled || profile.tosViolation ? 'fail' : 'pass'),
			need: null,
			have: null
		},
		{ key: 'rulesAccepted', status: accepted ? 'pass' : 'unknown', need: null, have: null }
	];

	const review = appealState(db, userId, now, profile);

	return {
		...base,
		season,
		participation: mine && {
			status: mine.status,
			band: mine.band,
			bandProvisional: mine.bandProvisional,
			ratingAtJoin: mine.ratingAtJoin,
			rulesVersionAccepted: mine.rulesVersionAccepted,
			needsReacceptance: mine.needsReacceptance,
			inTeam: mine.inTeam,
			nextStep: mine.nextStep
		},
		profileFresh,
		eligibility,
		inviteRequired: cfg.registration === 'invite_only',
		...review,
		flagged,
		player: getPlayer(db, userId, now)
	};
}
