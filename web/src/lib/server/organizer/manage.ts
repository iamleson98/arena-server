import { createHash } from 'node:crypto';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import { organizerIntent, season, seasonParticipant } from '../db/schema.ts';
import { appendAudit } from './audit.ts';
import { ALLOW_LIST_MAX } from './config.ts';
import { auditAction, driveIntent, type OrganizerContext, type Outcome } from './engine.ts';
import { markerFor, ulid } from './ids.ts';
import { buildForm, type ValidatedPlan } from './plan.ts';
import {
	activeAllowList,
	findIntentByMarker,
	findTournament,
	insertIntent,
	type IntentKind,
	type IntentRow
} from './store.ts';

export type ManageRefusal =
	| 'unknown_tournament'
	| 'not_portal_tournament'
	| 'tournament_started'
	| 'no_allow_list'
	| 'allow_list_empty'
	| 'allow_list_too_long'
	| 'not_removed'
	| 'still_active'
	| 'already_finished';

export type ManageOutcome =
	Outcome | { status: 'refused'; reason: ManageRefusal } | { status: 'unchanged' };

const listHash = (list: readonly string[]): string =>
	createHash('sha256').update(list.join(',')).digest('hex').slice(0, 16);

/** The portal's own confirmed tournament behind a Lichess id, with its creation intent. */
function portalTournament(ctx: OrganizerContext, lichessId: string) {
	const row = findTournament(ctx.db, lichessId);
	if (!row) return { ok: false as const, refusal: 'unknown_tournament' as const };
	if (!row.createdByPortal || !row.marker)
		return { ok: false as const, refusal: 'not_portal_tournament' as const };
	const create = findIntentByMarker(ctx.db, row.marker);
	if (!create || create.status !== 'confirmed' || create.lichessId !== lichessId) {
		return { ok: false as const, refusal: 'not_portal_tournament' as const };
	}
	return { ok: true as const, row, create };
}

function plan(intent: IntentRow): ValidatedPlan {
	return (intent.payload as { plan: ValidatedPlan }).plan;
}

/** Writes the intent (with its audit row) in one transaction, then drives it. */
async function submit(
	ctx: OrganizerContext,
	intent: {
		kind: IntentKind;
		seasonId: string | null;
		dedupeKey: string;
		payload: Record<string, unknown>;
		target: string;
		audit: Record<string, unknown>;
	},
	actor: string
): Promise<Outcome> {
	const at = ctx.now();
	const id = ulid(at);
	const row = ctx.db.transaction((tx) => {
		const { row: stored, created } = insertIntent(
			tx,
			{
				id,
				kind: intent.kind,
				seasonId: intent.seasonId,
				dedupeKey: intent.dedupeKey,
				payload: intent.payload,
				createdBy: actor
			},
			at
		);
		if (created) {
			appendAudit(tx, {
				at,
				actor,
				action: auditAction(intent.kind, 'planned'),
				target: intent.target,
				payload: {
					intentId: id,
					kind: intent.kind,
					seasonId: intent.seasonId,
					...intent.audit
				}
			});
		}
		return stored;
	});
	return driveIntent(ctx, row.id);
}

/**
 * Re-sends the allow-list of a not yet started portal tournament, regenerated from the active
 * participants. The update endpoints require the clock fields, so the whole form is rebuilt from
 * the stored plan. UNVERIFIED against the real Lichess: whether an update replaces or keeps
 * omitted fields (we always send all of them) and the maximum list length.
 */
export async function refreshAllowList(
	ctx: OrganizerContext,
	lichessId: string,
	actor: string
): Promise<ManageOutcome> {
	const found = portalTournament(ctx, lichessId);
	if (!found.ok) return { status: 'refused', reason: found.refusal };
	const { row, create } = found;
	if (row.status !== 'created' || row.startsAt <= ctx.now()) {
		return { status: 'refused', reason: 'tournament_started' };
	}
	const base = plan(create);
	if (base.allowList === null || !row.seasonId)
		return { status: 'refused', reason: 'no_allow_list' };

	const list = activeAllowList(ctx.db, row.seasonId);
	if (list.length === 0) return { status: 'refused', reason: 'allow_list_empty' };
	if (list.length > (ctx.allowListMax ?? ALLOW_LIST_MAX)) {
		return { status: 'refused', reason: 'allow_list_too_long' };
	}
	// The last list Lichess confirmed: the latest confirmed update, else the creation.
	const updates = ctx.db
		.select()
		.from(organizerIntent)
		.where(
			and(
				eq(organizerIntent.kind, 'update_allowlist'),
				eq(organizerIntent.lichessId, lichessId),
				eq(organizerIntent.status, 'confirmed')
			)
		)
		.orderBy(asc(sql`rowid`))
		.all();
	const baseIntent = updates.at(-1) ?? create;
	const baseList = (baseIntent.payload as { allowList?: string[] }).allowList ?? base.allowList;
	if (listHash(baseList) === listHash(list)) return { status: 'unchanged' };

	const next: ValidatedPlan = { ...base, allowList: list };
	const marker = create.marker ?? markerFor(create.id);
	return submit(
		ctx,
		{
			kind: 'update_allowlist',
			seasonId: row.seasonId,
			dedupeKey: `${lichessId}:${baseIntent.id}:${listHash(list)}`,
			payload: {
				tournamentKind: row.kind,
				lichessId,
				createIntentId: create.id,
				allowList: list,
				form: Object.fromEntries(buildForm(next, marker))
			},
			target: lichessId,
			audit: { lichessId, allowListSize: list.length, allowListHash: listHash(list) }
		},
		actor
	);
}

/** Terminates a portal tournament that has not finished (admin action, audited). */
export async function terminateTournament(
	ctx: OrganizerContext,
	lichessId: string,
	actor: string
): Promise<ManageOutcome> {
	const found = portalTournament(ctx, lichessId);
	if (!found.ok) return { status: 'refused', reason: found.refusal };
	const { row } = found;
	if (row.status === 'finished' || row.status === 'terminated') {
		return { status: 'refused', reason: 'already_finished' };
	}
	return submit(
		ctx,
		{
			kind: 'terminate',
			seasonId: row.seasonId,
			dedupeKey: lichessId,
			payload: { tournamentKind: row.kind, lichessId },
			target: lichessId,
			audit: { lichessId }
		},
		actor
	);
}

/**
 * Kicks a removed or disqualified participant from the team (`team:lead`). Refused for anyone
 * still active in a season of that team. A second call is a no-op until the person joins again.
 */
export async function removeFromTeam(
	ctx: OrganizerContext,
	request: { teamId: string; userId: string },
	actor: string
): Promise<ManageOutcome> {
	const userId = request.userId.toLowerCase();
	const statuses = ctx.db
		.select({ status: seasonParticipant.status })
		.from(seasonParticipant)
		.innerJoin(season, eq(season.id, seasonParticipant.seasonId))
		.where(and(eq(season.teamId, request.teamId), eq(seasonParticipant.userId, userId)))
		.all()
		.map((r) => r.status);
	if (statuses.includes('active') || statuses.includes('pending')) {
		return { status: 'refused', reason: 'still_active' };
	}
	if (!statuses.some((s) => s === 'removed' || s === 'dq')) {
		return { status: 'refused', reason: 'not_removed' };
	}
	const prefix = `${request.teamId}:${userId}:`;
	const kicks = ctx.db
		.select({ intent: organizerIntent, order: sql<number>`rowid` })
		.from(organizerIntent)
		.where(
			and(
				eq(organizerIntent.kind, 'kick_member'),
				like(organizerIntent.dedupeKey, `${prefix}%`)
			)
		)
		.orderBy(asc(sql`rowid`))
		.all();
	const last = kicks.at(-1);
	const latest = last?.intent;
	if (latest && (latest.status === 'planned' || latest.status === 'sent')) {
		return driveIntent(ctx, latest.id);
	}
	if (latest?.status === 'confirmed') {
		const rejoined = ctx.db
			.select({ order: sql<number>`rowid` })
			.from(organizerIntent)
			.where(
				and(
					eq(organizerIntent.kind, 'accept_request'),
					eq(organizerIntent.status, 'confirmed'),
					like(organizerIntent.dedupeKey, `${prefix}%`)
				)
			)
			.all()
			.some((accept) => accept.order > (last?.order ?? 0));
		if (!rejoined) return { status: 'confirmed', intentId: latest.id, lichessId: null };
	}
	return submit(
		ctx,
		{
			kind: 'kick_member',
			seasonId: null,
			dedupeKey: `${prefix}${kicks.length + 1}`,
			payload: { teamId: request.teamId, userId },
			target: userId,
			audit: { teamId: request.teamId, userId }
		},
		actor
	);
}
