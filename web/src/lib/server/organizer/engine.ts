import { LichessError, isLichessError } from '../lichess/errors.ts';
import type { LichessClient } from '../lichess/client.ts';
import type { OrganizerTokenProvider } from '../lichess/token.ts';
import type { Db } from '../db/connection.ts';
import { eq } from 'drizzle-orm';
import { tournament } from '../db/schema.ts';
import { appendAudit } from './audit.ts';
import {
	MAX_ATTEMPTS,
	ORGANIZER_PRIORITY,
	QUOTA_PRIVATE_PER_DAY,
	QUOTA_PUBLIC_PER_DAY,
	RETRY_BACKOFF_MS,
	SENT_STALE_MS
} from './config.ts';
import { markerOf } from './ids.ts';
import type { ValidatedPlan } from './plan.ts';
import {
	addQuota,
	findTournament,
	getIntent,
	moveIntent,
	upsertPortalTournament,
	usedQuota,
	type IntentKind,
	type IntentRow,
	type IntentStatus
} from './store.ts';

/** What the organizer actions need: callable from a route, a job (`JobContext` fits) or a test. */
export interface OrganizerContext {
	db: Db;
	client: LichessClient;
	tokens: OrganizerTokenProvider;
	now: () => number;
	signal?: AbortSignal;
	/** Overrides `ALLOW_LIST_MAX` (the real Lichess limit is unverified). */
	allowListMax?: number;
}

export type Outcome =
	| { status: 'confirmed'; intentId: string; lichessId: string | null }
	| {
			status: 'pending';
			intentId: string;
			reason: 'in_flight' | 'retry_later' | 'quota' | 'paused' | 'auth' | 'unknown_outcome';
	  }
	| { status: 'failed' | 'abandoned'; intentId: string; error: string };

export const CREATE_KINDS: readonly IntentKind[] = ['create_arena', 'create_swiss'];
const isCreate = (kind: IntentKind) => CREATE_KINDS.includes(kind);
const planOf = (row: IntentRow) => (row.payload as { plan: ValidatedPlan }).plan;
const formOf = (row: IntentRow) =>
	new URLSearchParams((row.payload as { form: Record<string, string> }).form);

/** Audit payload of an intent: ids and counts only, never the form, a password or a list. */
function auditPayload(
	row: IntentRow,
	extra: Record<string, unknown> = {}
): Record<string, unknown> {
	const payload = row.payload as Record<string, unknown>;
	const allowList = payload.allowList as string[] | undefined;
	return {
		intentId: row.id,
		kind: row.kind,
		seasonId: row.seasonId,
		marker: row.marker,
		lichessId: row.lichessId,
		attempts: row.attempts,
		...(typeof payload.userId === 'string' ? { userId: payload.userId } : {}),
		...(typeof payload.teamId === 'string' ? { teamId: payload.teamId } : {}),
		...(allowList ? { allowListSize: allowList.length } : {}),
		...extra
	};
}

export const auditAction = (kind: IntentKind, step: IntentStatus): string =>
	`organizer.${kind}.${step}`;

const ERROR_MAX = 300;
const describe = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX);

type Failure = 'definite' | 'not_sent' | 'unknown';

/** A 4xx from Lichess (not a 429) means nothing happened; a timeout, 5xx or garbage means we do not know. */
function classify(error: unknown): Failure {
	if (!isLichessError(error)) return 'unknown';
	if (error.kind === 'paused' || error.kind === 'auth') return 'not_sent';
	if (error.kind === 'http') {
		const status = error.status ?? 0;
		return status >= 400 && status < 500 && status !== 408 ? 'definite' : 'unknown';
	}
	return 'unknown';
}

async function send(ctx: OrganizerContext, row: IntentRow): Promise<string | null> {
	const options = { priority: ORGANIZER_PRIORITY, signal: ctx.signal };
	const payload = row.payload as Record<string, unknown>;
	const teamId = payload.teamId as string;
	const userId = payload.userId as string;
	const ok = (done: boolean) => {
		if (!done) throw new LichessError('http', 'Lichess answered ok=false', { status: 400 });
	};
	switch (row.kind) {
		case 'create_arena':
			return (await ctx.client.createArena(formOf(row), options)).id;
		case 'create_swiss':
			return (await ctx.client.createSwiss(planOf(row).teamId, formOf(row), options)).id;
		case 'update_allowlist': {
			const lichessId = payload.lichessId as string;
			if (payload.tournamentKind === 'arena') {
				await ctx.client.updateArena(lichessId, formOf(row), options);
			} else {
				await ctx.client.editSwiss(lichessId, formOf(row), options);
			}
			return lichessId;
		}
		case 'terminate': {
			const lichessId = payload.lichessId as string;
			ok(
				await ctx.client.terminateTournament(
					payload.tournamentKind as 'arena' | 'swiss',
					lichessId,
					options
				)
			);
			return lichessId;
		}
		case 'accept_request':
			ok(await ctx.client.acceptRequest(teamId, userId, options));
			return null;
		case 'decline_request':
			ok(await ctx.client.declineRequest(teamId, userId, options));
			return null;
		case 'kick_member':
			ok(await ctx.client.kickFromTeam(teamId, userId, options));
			return null;
	}
}

/**
 * Finds the tournament of an intent whose outcome is unknown. Arena: among the team's arenas
 * created by the organizer account near the planned start, the one whose description carries
 * the intent's marker (a marker on someone else's tournament never matches). Swiss descriptions
 * are not readable, so a swiss is matched on name, start, clock and rounds; if that is ambiguous
 * the intent stays unresolved for a human.
 */
async function reconcile(ctx: OrganizerContext, row: IntentRow): Promise<string | null> {
	const token = await ctx.tokens.current();
	if (token.status !== 'valid') throw new LichessError('auth', 'no organizer token available');
	const organizerId = token.credential.lichessId.toLowerCase();
	const plan = planOf(row);
	const { spec } = plan;
	const claimed = new Set(
		ctx.db
			.select({ id: tournament.lichessId, marker: tournament.marker })
			.from(tournament)
			.all()
			.filter((t) => t.marker !== null && t.marker !== row.marker)
			.map((t) => t.id)
	);
	const options = { priority: ORGANIZER_PRIORITY, signal: ctx.signal, createdBy: organizerId };
	const near = (startsAt: number) => Math.abs(startsAt - spec.startsAt) <= 60_000;
	const candidates: string[] = [];
	if (spec.kind === 'arena') {
		await ctx.client.teamArenas(
			plan.teamId,
			(item) => {
				if (
					item.createdBy.toLowerCase() === organizerId &&
					near(item.startsAt) &&
					item.minutes === spec.minutes &&
					item.clock.limit === spec.clock.limitSeconds &&
					item.clock.increment === spec.clock.incrementSeconds &&
					!claimed.has(item.id)
				) {
					candidates.push(item.id);
				}
			},
			options
		);
		for (const id of candidates) {
			const detail = await ctx.client.arena(id, {
				priority: ORGANIZER_PRIORITY,
				signal: ctx.signal
			});
			if (
				detail.createdBy?.toLowerCase() === organizerId &&
				markerOf(detail.description) === row.marker
			) {
				return id;
			}
		}
		return null;
	}
	await ctx.client.teamSwiss(
		plan.teamId,
		(item) => {
			if (
				item.createdBy.toLowerCase() === organizerId &&
				near(Date.parse(item.startsAt)) &&
				item.name === spec.name &&
				item.nbRounds === spec.rounds &&
				item.clock.limit === spec.clock.limitSeconds &&
				item.clock.increment === spec.clock.incrementSeconds &&
				!claimed.has(item.id)
			) {
				candidates.push(item.id);
			}
		},
		options
	);
	if (candidates.length > 1) throw new Error('ambiguous swiss match during reconcile');
	return candidates[0] ?? null;
}

/** Records a confirmed outcome (and the mirror row of a creation) with its audit row, atomically. */
function confirm(ctx: OrganizerContext, row: IntentRow, lichessId: string | null): Outcome {
	const at = ctx.now();
	const moved = ctx.db.transaction((tx) => {
		if (
			!moveIntent(
				tx,
				row,
				{ status: 'confirmed', lichessId: lichessId ?? undefined, lastError: null },
				at
			)
		) {
			return false;
		}
		if (isCreate(row.kind) && lichessId && row.seasonId && row.marker) {
			upsertPortalTournament(tx, {
				lichessId,
				marker: row.marker,
				seasonId: row.seasonId,
				plan: planOf(row)
			});
		}
		if (row.kind === 'terminate' && lichessId) {
			tx.update(tournament)
				.set({ status: 'terminated' })
				.where(eq(tournament.lichessId, lichessId))
				.run();
		}
		appendAudit(tx, {
			at,
			actor: row.createdBy,
			action: auditAction(row.kind, 'confirmed'),
			target: lichessId ?? row.id,
			payload: auditPayload({ ...row, lichessId })
		});
		return true;
	});
	if (!moved) {
		const current = getIntent(ctx.db, row.id);
		if (current?.status === 'confirmed') {
			return { status: 'confirmed', intentId: row.id, lichessId: current.lichessId };
		}
	}
	return { status: 'confirmed', intentId: row.id, lichessId };
}

function finish(
	ctx: OrganizerContext,
	row: IntentRow,
	status: 'failed' | 'abandoned',
	error: string
): Outcome {
	const at = ctx.now();
	ctx.db.transaction((tx) => {
		if (!moveIntent(tx, row, { status, lastError: error }, at)) return;
		appendAudit(tx, {
			at,
			actor: row.createdBy,
			action: auditAction(row.kind, status),
			target: row.lichessId ?? row.id,
			payload: auditPayload(row, { error })
		});
	});
	return { status, intentId: row.id, error };
}

/**
 * Drives one intent through planned -> sent -> confirmed|failed|abandoned. Safe to call twice and
 * from a crashed state: a confirmed intent is never re-sent, and a creation whose outcome is
 * unknown is reconciled by marker before any retry. Never throws for a Lichess failure.
 */
export async function driveIntent(
	ctx: OrganizerContext,
	intentId: string,
	options: { respectBackoff?: boolean } = {}
): Promise<Outcome> {
	const row = getIntent(ctx.db, intentId);
	if (!row) throw new Error(`unknown organizer intent ${intentId}`);
	if (row.status === 'confirmed') {
		return { status: 'confirmed', intentId, lichessId: row.lichessId };
	}
	if (row.status === 'failed' || row.status === 'abandoned') {
		return { status: row.status, intentId, error: row.lastError ?? row.status };
	}
	const now = ctx.now();
	if (row.status === 'sent' && now - row.updatedAt < SENT_STALE_MS) {
		return { status: 'pending', intentId, reason: 'in_flight' };
	}
	if (
		options.respectBackoff &&
		row.status === 'planned' &&
		row.attempts > 0 &&
		now - row.updatedAt < RETRY_BACKOFF_MS * row.attempts
	) {
		return { status: 'pending', intentId, reason: 'retry_later' };
	}

	const create = isCreate(row.kind);
	if (create && (row.status === 'sent' || row.attempts > 0)) {
		try {
			const found = await reconcile(ctx, row);
			if (found) return confirm(ctx, row, found);
		} catch (error) {
			return noteUnknown(ctx, row, error);
		}
	}
	if (row.attempts >= MAX_ATTEMPTS) {
		return finish(ctx, row, 'abandoned', row.lastError ?? 'retries exhausted');
	}
	if (row.kind === 'update_allowlist' || row.kind === 'terminate') {
		const lichessId = (row.payload as { lichessId: string }).lichessId;
		const mirrored = findTournament(ctx.db, lichessId);
		const stale =
			row.kind === 'terminate'
				? mirrored?.status === 'finished' || mirrored?.status === 'terminated'
				: mirrored?.status !== 'created' || mirrored.startsAt <= now;
		if (!mirrored || stale) {
			const reason = row.kind === 'terminate' ? 'tournament_finished' : 'tournament_started';
			return finish(ctx, row, 'failed', reason);
		}
	}

	const isPrivate = create && planOf(row).isPrivate;
	const claim = ctx.db.transaction((tx) => {
		if (create) {
			const used = usedQuota(tx, now);
			const limit = isPrivate ? QUOTA_PRIVATE_PER_DAY : QUOTA_PUBLIC_PER_DAY;
			if ((isPrivate ? used.private : used.public) >= limit) return 'quota';
		}
		if (!moveIntent(tx, row, { status: 'sent', attempts: row.attempts + 1 }, now))
			return 'lost';
		if (create) addQuota(tx, now, isPrivate, 1);
		return 'ok';
	});
	if (claim === 'quota') return { status: 'pending', intentId, reason: 'quota' };
	if (claim === 'lost') return { status: 'pending', intentId, reason: 'in_flight' };

	const sent: IntentRow = { ...row, status: 'sent', attempts: row.attempts + 1, updatedAt: now };
	try {
		const lichessId = await send(ctx, sent);
		return confirm(ctx, sent, lichessId ?? row.lichessId);
	} catch (error) {
		return afterFailure(ctx, sent, error, isPrivate);
	}
}

/** Moves a failed send to its next state: refused for good, not sent (retry free), or unknown. */
async function afterFailure(
	ctx: OrganizerContext,
	sent: IntentRow,
	error: unknown,
	isPrivate: boolean
): Promise<Outcome> {
	const kind = classify(error);
	const message = describe(error);
	const create = isCreate(sent.kind);
	if (kind === 'unknown') {
		if (create) {
			try {
				const found = await reconcile(ctx, sent);
				if (found) return confirm(ctx, sent, found);
			} catch (reconcileError) {
				return noteUnknown(ctx, sent, reconcileError, message);
			}
		}
		const at = ctx.now();
		moveIntent(ctx.db, sent, { status: 'planned', lastError: message }, at);
		return { status: 'pending', intentId: sent.id, reason: 'unknown_outcome' };
	}
	// Nothing happened on Lichess: give the quota slot back.
	const at = ctx.now();
	if (create) ctx.db.transaction((tx) => addQuota(tx, at, isPrivate, -1));
	if (kind === 'definite') return finish(ctx, sent, 'failed', message);
	moveIntent(
		ctx.db,
		sent,
		{
			status: 'planned',
			attempts: sent.attempts - 1,
			lastError: message
		},
		at
	);
	const auth = isLichessError(error) && error.kind === 'auth';
	return { status: 'pending', intentId: sent.id, reason: auth ? 'auth' : 'paused' };
}

/** The outcome stays unknown (reconcile itself failed): keep `sent`, remember why. */
function noteUnknown(
	ctx: OrganizerContext,
	row: IntentRow,
	error: unknown,
	previous?: string
): Outcome {
	moveIntent(
		ctx.db,
		row,
		{
			status: row.status === 'planned' ? 'planned' : 'sent',
			lastError: previous ?? describe(error)
		},
		ctx.now()
	);
	return { status: 'pending', intentId: row.id, reason: 'unknown_outcome' };
}
