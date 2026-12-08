import { createHash } from 'node:crypto';
import { appendAudit } from './audit.ts';
import { driveIntent, auditAction, type OrganizerContext, type Outcome } from './engine.ts';
import { markerFor, ulid } from './ids.ts';
import { buildForm, planTournament, type PlanError, type TournamentSpec } from './plan.ts';
import {
	activeAllowList,
	findIntent,
	insertIntent,
	loadSeason,
	scheduledStartsAt,
	usedQuota
} from './store.ts';

export interface SeasonTournamentPlan {
	seasonId: string;
	spec: TournamentSpec;
	/** Same key = same tournament (a double submit): defaults to season, kind, start and name. */
	idempotencyKey?: string;
}

export type CreateOutcome = Outcome | { status: 'refused'; errors: PlanError[] };

const naturalKey = (plan: SeasonTournamentPlan): string =>
	createHash('sha256')
		.update(`${plan.seasonId}|${plan.spec.kind}|${plan.spec.startsAt}|${plan.spec.name.trim()}`)
		.digest('hex');

/**
 * Creates a season tournament on Lichess through the organizer account. Validation (season
 * module, Lichess form limits, daily quota) happens before anything is written or sent; then an
 * intent row is written, the call is made and the outcome recorded. A repeated call with the
 * same key never sends twice.
 */
export async function createSeasonTournament(
	ctx: OrganizerContext,
	plan: SeasonTournamentPlan,
	actor: string
): Promise<CreateOutcome> {
	const kind = plan.spec.kind === 'arena' ? 'create_arena' : 'create_swiss';
	const dedupeKey = plan.idempotencyKey ?? naturalKey(plan);
	const existing = findIntent(ctx.db, kind, dedupeKey);
	if (existing) return driveIntent(ctx, existing.id);

	const token = await ctx.tokens.current();
	if (token.status !== 'valid') return { status: 'refused', errors: ['no_organizer_token'] };

	const at = ctx.now();
	const planned = ctx.db.transaction((tx) => {
		const season = loadSeason(tx, plan.seasonId);
		if (!season) return { ok: false as const, errors: ['unknown_season' as PlanError] };
		const result = planTournament({
			season,
			spec: plan.spec,
			now: at,
			scheduledStartsAt: scheduledStartsAt(tx, season.id),
			quota: usedQuota(tx, at),
			allowList: plan.spec.prizeDeciding ? activeAllowList(tx, season.id) : [],
			allowListMax: ctx.allowListMax
		});
		if (!result.ok) return { ok: false as const, errors: result.errors };
		const id = ulid(at);
		const marker = markerFor(id);
		const { row } = insertIntent(
			tx,
			{
				id,
				kind,
				seasonId: season.id,
				dedupeKey,
				marker,
				payload: {
					plan: result.plan,
					form: Object.fromEntries(buildForm(result.plan, marker))
				},
				createdBy: actor
			},
			at
		);
		if (row.id === id) {
			appendAudit(tx, {
				at,
				actor,
				action: auditAction(kind, 'planned'),
				target: id,
				payload: {
					intentId: id,
					kind,
					seasonId: season.id,
					marker,
					name: result.plan.spec.name,
					startsAt: result.plan.spec.startsAt,
					private: result.plan.isPrivate,
					allowListSize: result.plan.allowList?.length ?? null
				}
			});
		}
		return { ok: true as const, intentId: row.id };
	});
	if (!planned.ok) return { status: 'refused', errors: planned.errors };
	return driveIntent(ctx, planned.intentId);
}
