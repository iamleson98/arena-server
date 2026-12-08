import { and, eq, ne } from 'drizzle-orm';
import { season, seasonParticipant, user } from '../db/schema.ts';
import type { Conn } from '../sync/state.ts';
import { activeTeamIds } from '../sync/mirror.ts';
import type { JobDefinition } from '../sync/types.ts';
import { appendAudit } from './audit.ts';
import { ORGANIZER_PRIORITY } from './config.ts';
import { auditAction, driveIntent, type OrganizerContext } from './engine.ts';
import { ulid } from './ids.ts';
import { getIntent, insertIntent, unfinishedIntents, type IntentKind } from './store.ts';

export type RequestDecision = 'accept' | 'decline' | 'hold';

/**
 * Pure decision on one join request. Flagged accounts are never accepted; an `active` participant
 * is accepted; someone still `pending` on the portal is left waiting (declining would make them
 * re-request); everyone else (removed, disqualified, never registered) is declined.
 */
export function decideRequest(input: {
	flagged: boolean;
	participantStatuses: readonly string[];
}): RequestDecision {
	if (input.flagged) return 'decline';
	if (input.participantStatuses.includes('active')) return 'accept';
	if (input.participantStatuses.includes('pending')) return 'hold';
	return 'decline';
}

function participation(conn: Conn, teamId: string, userId: string) {
	return conn
		.select({ seasonId: seasonParticipant.seasonId, status: seasonParticipant.status })
		.from(seasonParticipant)
		.innerJoin(season, eq(season.id, seasonParticipant.seasonId))
		.where(
			and(
				eq(season.teamId, teamId),
				ne(season.status, 'final'),
				eq(seasonParticipant.userId, userId)
			)
		)
		.all();
}

const mirrorFlagged = (conn: Conn, userId: string): boolean => {
	const row = conn
		.select({ disabled: user.disabled, tosViolation: user.tosViolation })
		.from(user)
		.where(eq(user.lichessId, userId))
		.get();
	return Boolean(row?.disabled || row?.tosViolation);
};

export interface RequestsSummary {
	accepted: number;
	declined: number;
	held: number;
	failed: number;
	pending: number;
}

/** Handles the pending join requests of one team through intent rows (idempotent per request). */
export async function processTeamRequests(
	ctx: OrganizerContext,
	teamId: string,
	actor: string,
	isPaused: () => boolean = () => false
): Promise<RequestsSummary> {
	const summary: RequestsSummary = { accepted: 0, declined: 0, held: 0, failed: 0, pending: 0 };
	const requests = await ctx.client.teamRequests(teamId, {
		priority: ORGANIZER_PRIORITY,
		signal: ctx.signal
	});
	for (const entry of requests) {
		if (isPaused()) break;
		const userId = entry.request.userId.toLowerCase();
		const rows = participation(ctx.db, teamId, userId);
		const decision = decideRequest({
			flagged:
				entry.user.disabled === true ||
				entry.user.tosViolation === true ||
				mirrorFlagged(ctx.db, userId),
			participantStatuses: rows.map((r) => r.status)
		});
		if (decision === 'hold') {
			summary.held++;
			continue;
		}
		const kind: IntentKind = decision === 'accept' ? 'accept_request' : 'decline_request';
		const at = ctx.now();
		const id = ulid(at);
		const seasonId =
			rows.find((r) => r.status === 'active')?.seasonId ?? rows[0]?.seasonId ?? null;
		const intent = ctx.db.transaction((tx) => {
			const { row, created } = insertIntent(
				tx,
				{
					id,
					kind,
					seasonId,
					dedupeKey: `${teamId}:${userId}:${entry.request.date}`,
					payload: { teamId, userId, requestedAt: entry.request.date },
					createdBy: actor
				},
				at
			);
			if (created) {
				appendAudit(tx, {
					at,
					actor,
					action: auditAction(kind, 'planned'),
					target: userId,
					payload: { intentId: id, kind, seasonId, teamId, userId }
				});
			}
			return row;
		});
		const outcome = await driveIntent(ctx, intent.id, { respectBackoff: true });
		if (outcome.status === 'confirmed') {
			if (getIntent(ctx.db, intent.id)?.kind === 'accept_request') summary.accepted++;
			else summary.declined++;
		} else if (outcome.status === 'pending') summary.pending++;
		else summary.failed++;
	}
	return summary;
}

/** `team_requests`, every 2 minutes: accepts the active participants' requests, declines the rest. */
export const acceptTeamRequestsJob: JobDefinition = {
	name: 'team_requests',
	cadenceMs: 120_000,
	async run(context) {
		const token = await context.tokens.current();
		if (token.status !== 'valid') return { items: 0, skipped: true };
		const teams = activeTeamIds(context.db, context.config.teamId);
		if (teams.length === 0) return { items: 0, skipped: true };
		let items = 0;
		let failedItems = 0;
		let partial = false;
		for (const teamId of teams) {
			const summary = await processTeamRequests(context, teamId, 'system:team_requests', () =>
				context.lane.isPaused()
			);
			items += summary.accepted + summary.declined;
			failedItems += summary.failed;
			if (context.lane.isPaused()) partial = true;
		}
		return { items, failedItems, ...(partial ? { partial } : {}) };
	}
};

const RESUMABLE: readonly IntentKind[] = [
	'create_arena',
	'create_swiss',
	'update_allowlist',
	'terminate',
	'kick_member'
];

/**
 * `organizer_intents`, every minute: finishes organizer actions that a crash, a timeout or a
 * pause left half way (reconciling creations by marker before any retry). Join requests are not
 * resumed here: the request list drives them with the current decision.
 */
export const resumeOrganizerIntentsJob: JobDefinition = {
	name: 'organizer_intents',
	cadenceMs: 60_000,
	onDemand: true,
	async run(context) {
		const open = unfinishedIntents(context.db, RESUMABLE);
		if (open.length === 0) return { items: 0, skipped: true };
		let items = 0;
		let failedItems = 0;
		for (const row of open) {
			if (context.lane.isPaused()) return { items, failedItems, partial: true };
			const outcome = await driveIntent(context, row.id, { respectBackoff: true });
			if (outcome.status === 'confirmed') items++;
			else if (outcome.status === 'failed' || outcome.status === 'abandoned') failedItems++;
		}
		return { items, failedItems };
	}
};
