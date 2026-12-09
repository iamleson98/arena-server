import { and, eq, lte } from 'drizzle-orm';
import type { Db } from '#lib/server/db/connection.js';
import { flagReport, seasonStanding, user as userTable } from '#lib/server/db/schema.js';
import {
	APPEAL_TOP_RANK,
	getCurrentRules,
	getMyParticipation,
	getMyAppeal
} from '#lib/server/participation/index.js';
import { getPlayerSeason } from '#lib/server/portal/index.js';
import { pickSeason, seasonSummary } from '#lib/server/portal/common.js';
import { appealSeasonRow } from './seasons.server.js';
import { effectiveConfig } from '#lib/server/seasons/config.js';
import type { AppealState, EligibilityItem, ParticipationView, SeasonBasics } from './types.js';

/**
 * Everything the account UI needs about one signed-in player, read from the database only:
 * the season, their participation, the eligibility checklist and the appeal state. Never a
 * write, so it can be polled.
 */
type Profile = Pick<typeof userTable.$inferSelect, 'displayName' | 'disabled'>;

const isFlagged = (db: Db, seasonId: string, userId: number, profile: Profile): boolean =>
	profile.disabled ||
	db
		.select({ id: flagReport.id })
		.from(flagReport)
		.where(and(eq(flagReport.seasonId, seasonId), eq(flagReport.userId, userId)))
		.get() !== undefined;

/**
 * The appeal side of a player, about the season in REVIEW (not the one a new player would join): the
 * next season may already be open while the previous one's appeal window still runs.
 */
function appealState(
	db: Db,
	userId: number,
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
	const flagged = isFlagged(db, row.id, userId, profile);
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
	userId: number,
	now: number
): ParticipationView | null {
	const profile = db
		.select({ displayName: userTable.displayName, disabled: userTable.disabled })
		.from(userTable)
		.where(eq(userTable.id, userId))
		.get();
	if (!profile) return null;
	const row = pickSeason(db);
	const rules = getCurrentRules(db, now);
	const base = {
		serverNow: now,
		authenticated: true as const,
		user: { name: profile.displayName },
		rulesVersion: rules?.version ?? null
	};
	if (!row) {
		return {
			...base,
			season: null,
			participation: null,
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
		joinable: summary.status === 'scheduled' || summary.status === 'live'
	};
	const mine = getMyParticipation(db, { seasonId: row.id, userId }, now);
	const cfg = effectiveConfig(row);
	const flagged = isFlagged(db, row.id, userId, profile);
	const accepted = mine !== null && mine.rulesVersionAccepted !== null && !mine.needsReacceptance;
	const eligibility: EligibilityItem[] = [
		{
			key: 'goodStanding',
			status: profile.disabled ? 'fail' : 'pass',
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
			rulesVersionAccepted: mine.rulesVersionAccepted,
			needsReacceptance: mine.needsReacceptance,
			nextStep: mine.nextStep
		},
		eligibility,
		inviteRequired: cfg.registration === 'invite_only',
		...review,
		flagged,
		player: getPlayerSeason(db, profile.displayName, now)
	};
}
