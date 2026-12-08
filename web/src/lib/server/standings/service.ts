import { createHash } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { auditLog, podiumWatch, season, seasonParticipant, trophy, user } from '../db/schema.ts';
import {
	DAY_MS,
	HOUR_MS,
	finalise,
	finishedPastCap,
	seasonStandings,
	type FinaliseBlock,
	type HeadToHead,
	type Podium,
	type PodiumResolution,
	type SeasonState
} from '../season/index.ts';
import type { Conn } from '../sync/state.ts';
import { requestResync } from '../sync/jobs/tournamentFinalize.ts';
import { audit } from './audit.ts';
import {
	countOpenAppeals,
	lifecycleFacts,
	loadProfileChecks,
	loadSeason,
	loadTournaments,
	seasonConfig
} from './loader.ts';
import { enqueueSeasonPurge } from './purge.ts';
import { recomputeSeason, seasonPodium } from './recompute.ts';
import { storeStandings } from './writer.ts';

/** How long after `final` the top 3 are re-checked (D-23). */
export const PODIUM_WATCH_DAYS = 180;

/**
 * An owner's resolution of a top-3 tie. `shared` declares the tied users share the place;
 * `playoff` carries the Lichess playoff result as tiers, best first. `auditRef` is the `seq` of the
 * audit entry that recorded the decision; one that does not exist is ignored.
 */
export interface FinaliseResolution extends PodiumResolution {
	tiers?: readonly (readonly string[])[];
}

export type FinaliseOutcome =
	| { kind: 'unknown_season' }
	| { kind: 'invalid_input'; detail: string }
	| { kind: 'already_final' }
	/** The podium is not the one the owner reviewed (a re-sync, a disqualification, a tie decision moved it). */
	| { kind: 'podium_changed'; digest: string }
	| { kind: 'blocked'; reasons: readonly FinaliseBlock[]; resyncRequested: number }
	| {
			kind: 'ok';
			trophies: readonly { userId: string; rank: number; shared: boolean }[];
	  };

/**
 * A fingerprint of what the owner is about to confirm: the places, the tied groups and the tie
 * decision (by its audit reference). The review page carries it into the finalise form and the
 * service compares it again inside its transaction, so a podium that moved after the review (a
 * re-sync, a disqualification, a second admin's tie decision) is never finalised unseen.
 */
export function podiumDigest(podium: Podium, decision: FinaliseResolution | null): string {
	const canonical = JSON.stringify({
		places: podium.places.map((p) => [p.place, p.userId]),
		ties: podium.ties.map((t) => [t.sharedPlace, [...t.userIds].sort()]),
		decision: decision?.auditRef ?? null
	});
	return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

const playoffOf = (resolution: FinaliseResolution | undefined): HeadToHead | undefined => {
	const tiers = resolution?.kind === 'playoff' ? resolution.tiers : undefined;
	if (!tiers) return undefined;
	return (ids) => {
		const wanted = new Set(ids);
		const ordered = tiers
			.map((tier) => tier.filter((id) => wanted.has(id)))
			.filter((tier) => tier.length > 0);
		return ordered.flat().length === ids.length ? ordered : null;
	};
};

/** The declared shared places, only when the audit entry that records the decision exists. */
const recordedShare = (
	conn: Conn,
	resolution: FinaliseResolution | undefined
): FinaliseResolution | undefined =>
	resolution?.kind === 'shared' &&
	conn
		.select({ seq: auditLog.seq })
		.from(auditLog)
		.where(eq(auditLog.seq, Number(resolution.auditRef)))
		.get() !== undefined
		? resolution
		: undefined;

/**
 * Re-syncs every tournament that still scores, so the freshness guard of `finalise` can pass; the
 * `tournament_finalize` job picks the flags up on its next run. Returns how many were requested.
 */
export function requestFreshResyncForReview(
	db: Conn,
	seasonId: string,
	now: number = Date.now()
): number {
	const row = db.select().from(season).where(eq(season.id, seasonId)).get();
	if (!row) return 0;
	const { closingCapMs } = seasonConfig(row);
	let requested = 0;
	for (const t of loadTournaments(db, row).facts) {
		if (t.status !== 'finished' || finishedPastCap(t.finishedAt, row, closingCapMs)) continue;
		if (requestResync(db, t.id, now)) requested++;
	}
	return requested;
}

/**
 * The only way a season becomes `final`, exactly once: recomputes from the mirror, asks the
 * lifecycle guard (frozen, review window elapsed, re-sync and profile checks within the last hour,
 * no pending bracket, ties resolved), then in ONE transaction flips `review -> final`, stores the
 * standings, writes the trophies, the podium watch and the audit entry, and queues the purge.
 * When only the freshness is missing it also requests the re-syncs.
 */
export function finaliseSeason(
	db: Db,
	seasonId: string,
	actor: string,
	resolution?: FinaliseResolution,
	now: number = Date.now(),
	expectedDigest?: string
): FinaliseOutcome {
	const outcome = db.transaction((tx): FinaliseOutcome => {
		const loaded = loadSeason(tx, seasonId);
		if (!loaded) return { kind: 'unknown_season' };
		if (loaded.status === 'final') return { kind: 'already_final' };
		const computed = seasonStandings(loaded.input);
		if (!computed.ok) {
			return {
				kind: 'invalid_input',
				detail: computed.errors.map((e) => e.message).join('; ')
			};
		}
		const standings = computed.value;
		const verified = recordedShare(tx, resolution);
		const podium = seasonPodium(tx, loaded, standings, playoffOf(resolution));
		const digest = podiumDigest(podium, resolution ?? null);
		if (expectedDigest !== undefined && expectedDigest !== digest) {
			return { kind: 'podium_changed', digest };
		}
		const top = standings.rows.slice(0, 20).map((r) => r.userId);
		const facts = lifecycleFacts(
			loaded.row,
			loaded.config,
			loaded.facts,
			standings,
			loadProfileChecks(tx, top),
			countOpenAppeals(tx, seasonId)
		);
		const decision = finalise(loaded.status, facts, podium, now, verified);
		if (decision.kind === 'already_final') return { kind: 'already_final' };
		if (decision.kind === 'blocked') {
			return { kind: 'blocked', reasons: decision.reasons, resyncRequested: 0 };
		}
		const flipped = tx
			.update(season)
			.set({ status: 'final' })
			.where(and(eq(season.id, seasonId), eq(season.status, 'review')))
			.run();
		if (flipped.changes !== 1) return { kind: 'already_final' };

		storeStandings(tx, seasonId, standings, now);
		const awards = [
			...podium.places.map((p) => ({ userId: p.userId, rank: p.place, shared: false })),
			...podium.ties.flatMap((t) =>
				t.userIds.map((userId) => ({ userId, rank: t.sharedPlace, shared: true }))
			)
		];
		for (const award of awards) {
			tx.insert(trophy)
				.values({ id: crypto.randomUUID(), seasonId, ...award, awardedAt: now })
				.run();
			tx.insert(podiumWatch)
				.values({
					seasonId,
					userId: award.userId,
					rank: award.rank,
					nextCheckAt: now + DAY_MS,
					watchUntil: now + PODIUM_WATCH_DAYS * DAY_MS
				})
				.run();
		}
		audit(tx, {
			at: now,
			actor,
			action: 'season.finalise',
			target: seasonId,
			payload: {
				trophies: awards,
				resolution: verified
					? {
							kind: verified.kind,
							auditRef: verified.auditRef,
							userIds: verified.userIds
						}
					: null,
				standingsRows: standings.rows.length
			}
		});
		enqueueSeasonPurge(tx, `cf_purge:season:${seasonId}:final`, now);
		return { kind: 'ok', trophies: awards };
	});
	if (outcome.kind === 'blocked' && outcome.reasons.includes('final_resync_not_recent')) {
		return { ...outcome, resyncRequested: requestFreshResyncForReview(db, seasonId, now) };
	}
	return outcome;
}

export type DisqualifyOutcome =
	| { ok: true; changed: boolean }
	| { ok: false; error: 'unknown_season' | 'season_final' | 'not_participant' | 'invalid_input' };

/**
 * Excludes a player (status `dq`) and recomputes every tournament's ranks and points without them.
 * After `final` the standings are frozen: use `revokeTrophy` instead.
 */
export function disqualify(
	db: Db,
	seasonId: string,
	userId: string,
	reason: string,
	actor: string,
	now: number = Date.now()
): DisqualifyOutcome {
	return db.transaction((tx): DisqualifyOutcome => {
		const row = tx.select().from(season).where(eq(season.id, seasonId)).get();
		if (!row) return { ok: false, error: 'unknown_season' };
		if (row.status === 'final') return { ok: false, error: 'season_final' };
		const participant = tx
			.select()
			.from(seasonParticipant)
			.where(
				and(eq(seasonParticipant.seasonId, seasonId), eq(seasonParticipant.userId, userId))
			)
			.get();
		if (!participant) return { ok: false, error: 'not_participant' };
		if (participant.status === 'dq') return { ok: true, changed: false };
		tx.update(seasonParticipant)
			.set({ status: 'dq', reason })
			.where(
				and(eq(seasonParticipant.seasonId, seasonId), eq(seasonParticipant.userId, userId))
			)
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'season.disqualify',
			target: userId,
			payload: { seasonId, reason, previousStatus: participant.status }
		});
		const recomputed = recomputeSeason(tx, seasonId, now, actor);
		if (!recomputed.ok) throw new Error(`recompute failed: ${recomputed.error}`);
		enqueueSeasonPurge(tx, `cf_purge:dq:${seasonId}:${userId}:${now}`, now);
		return { ok: true, changed: true };
	});
}

export type RevokeOutcome =
	{ ok: true; rank: number; shared: boolean } | { ok: false; error: 'no_active_trophy' };

/**
 * Revokes a player's active trophy with a reason. Never promotes anybody: the rank stays empty
 * until the owner re-awards it explicitly (D-11).
 */
export function revokeTrophy(
	db: Db,
	seasonId: string,
	userId: string,
	reason: string,
	actor: string,
	now: number = Date.now()
): RevokeOutcome {
	return db.transaction((tx): RevokeOutcome => {
		const held = tx
			.select()
			.from(trophy)
			.where(
				and(
					eq(trophy.seasonId, seasonId),
					eq(trophy.userId, userId),
					isNull(trophy.revokedAt)
				)
			)
			.get();
		if (!held) return { ok: false, error: 'no_active_trophy' };
		tx.update(trophy).set({ revokedAt: now, reason }).where(eq(trophy.id, held.id)).run();
		audit(tx, {
			at: now,
			actor,
			action: 'trophy.revoke',
			target: userId,
			payload: { seasonId, rank: held.rank, shared: held.shared, reason }
		});
		enqueueSeasonPurge(tx, `cf_purge:revoke:${seasonId}:${userId}:${now}`, now);
		return { ok: true, rank: held.rank, shared: held.shared };
	});
}

export type ReinstateOutcome =
	| { ok: true; changed: boolean; previousStatus: string }
	| {
			ok: false;
			error: 'unknown_season' | 'season_final' | 'not_participant' | 'not_excluded';
	  };

/**
 * Brings a disqualified or removed player back (`dq` or `removed` -> `active`) after an accepted
 * appeal or an owner decision: compare-and-set on the status, the reason replaced by the new one
 * (the old one stays in the audit entry), every tournament's ranks and points recomputed with them,
 * the cache purge queued. After `final` the standings are frozen, like `disqualify`. A Lichess flag
 * on the account (`tosViolation`/`disabled`) still excludes them at scoring time: it is not ours to lift.
 */
export function reinstateParticipant(
	db: Db,
	seasonId: string,
	userId: string,
	reason: string,
	actor: string,
	now: number = Date.now()
): ReinstateOutcome {
	return db.transaction((tx): ReinstateOutcome => {
		const row = tx.select().from(season).where(eq(season.id, seasonId)).get();
		if (!row) return { ok: false, error: 'unknown_season' };
		if (row.status === 'final') return { ok: false, error: 'season_final' };
		const where = and(
			eq(seasonParticipant.seasonId, seasonId),
			eq(seasonParticipant.userId, userId)
		);
		const participant = tx.select().from(seasonParticipant).where(where).get();
		if (!participant) return { ok: false, error: 'not_participant' };
		if (participant.status !== 'dq' && participant.status !== 'removed') {
			return participant.status === 'active'
				? { ok: true, changed: false, previousStatus: participant.status }
				: { ok: false, error: 'not_excluded' };
		}
		const flipped = tx
			.update(seasonParticipant)
			.set({ status: 'active', reason })
			.where(and(where, eq(seasonParticipant.status, participant.status)))
			.run();
		if (flipped.changes !== 1) return { ok: true, changed: false, previousStatus: 'active' };
		audit(tx, {
			at: now,
			actor,
			action: 'season.reinstate',
			target: userId,
			payload: {
				seasonId,
				reason,
				previousStatus: participant.status,
				previousReason: participant.reason
			}
		});
		const recomputed = recomputeSeason(tx, seasonId, now, actor);
		if (!recomputed.ok) throw new Error(`recompute failed: ${recomputed.error}`);
		enqueueSeasonPurge(tx, `cf_purge:reinstate:${seasonId}:${userId}:${now}`, now);
		return { ok: true, changed: true, previousStatus: participant.status };
	});
}

/** What the review screen needs to say why a finalise would be refused, without changing anything. */
export interface FinalisePreview {
	status: SeasonState;
	/** The provisional podium from the mirror right now, the owner's tie decision applied. */
	podium: Podium;
	/** Exactly what `finaliseSeason` would answer with; empty when it would go through. */
	blocks: readonly FinaliseBlock[];
	frozenAt: number | null;
	reviewEndsAt: number | null;
	/** Tournaments that score, and how many lack a final re-sync within the last hour. */
	scoredTournaments: number;
	staleTournaments: number;
	/** The current top 20 and how many of their profiles were not checked within the last hour. */
	topProfiles: number;
	staleProfiles: number;
	bracketPending: number;
	openAppeals: number;
	decision: FinaliseResolution | null;
	/** `podiumDigest` of what is shown: the finalise form returns it. */
	digest: string;
}

export type FinalisePreviewResult =
	| { kind: 'unknown_season' }
	| { kind: 'invalid_input'; detail: string }
	| { kind: 'already_final' }
	| { kind: 'ok'; preview: FinalisePreview };

const isRecent = (at: number | null | undefined, now: number): boolean =>
	at !== null && at !== undefined && at <= now && now - at <= HOUR_MS;

/**
 * The finalise guard evaluated read-only, with the same inputs as `finaliseSeason` (recomputed from
 * the mirror, the latest recorded tie decision), so the checklist can show each reason that would
 * block it. Writes nothing and requests no re-sync.
 */
export function finalisePreview(
	db: Db,
	seasonId: string,
	now: number = Date.now()
): FinalisePreviewResult {
	const loaded = loadSeason(db, seasonId);
	if (!loaded) return { kind: 'unknown_season' };
	if (loaded.status === 'final') return { kind: 'already_final' };
	const computed = seasonStandings(loaded.input);
	if (!computed.ok) {
		return { kind: 'invalid_input', detail: computed.errors.map((e) => e.message).join('; ') };
	}
	const standings = computed.value;
	const decision = latestTieDecision(db, seasonId);
	const podium = seasonPodium(db, loaded, standings, playoffOf(decision ?? undefined));
	const top = standings.rows.slice(0, 20).map((r) => r.userId);
	const checks = loadProfileChecks(db, top);
	const openAppeals = countOpenAppeals(db, seasonId);
	const facts = lifecycleFacts(
		loaded.row,
		loaded.config,
		loaded.facts,
		standings,
		checks,
		openAppeals
	);
	const result = finalise(
		loaded.status,
		facts,
		podium,
		now,
		recordedShare(db, decision ?? undefined)
	);
	const scored = loaded.facts.filter(
		(t) =>
			t.status === 'finished' &&
			!finishedPastCap(t.finishedAt, loaded.row, loaded.config.closingCapMs)
	);
	return {
		kind: 'ok',
		preview: {
			status: loaded.status,
			podium,
			blocks: result.kind === 'blocked' ? result.reasons : [],
			frozenAt: loaded.row.frozenAt,
			reviewEndsAt: loaded.row.reviewEndsAt,
			scoredTournaments: scored.length,
			staleTournaments: scored.filter((t) => !isRecent(t.lastFinalSyncAt, now)).length,
			topProfiles: top.length,
			staleProfiles: top.filter((id) => !isRecent(checks.get(id), now)).length,
			bracketPending: facts.bracketPendingCount,
			openAppeals,
			decision,
			digest: podiumDigest(podium, decision)
		}
	};
}

/** `audit_log.action` of the owner's decision on a top-3 tie (what `FinaliseResolution.auditRef` points at). */
export const TIE_DECISION_ACTION = 'season.tie_decision';

/** The latest recorded tie decision of a season, shaped for `finaliseSeason`; null when none. */
export function latestTieDecision(db: Db, seasonId: string): FinaliseResolution | null {
	const row = db
		.select()
		.from(auditLog)
		.where(and(eq(auditLog.action, TIE_DECISION_ACTION), eq(auditLog.target, seasonId)))
		.orderBy(desc(auditLog.seq))
		.limit(1)
		.get();
	if (!row) return null;
	const payload = row.payload as {
		kind?: unknown;
		userIds?: unknown;
		tiers?: unknown;
	};
	if (payload.kind !== 'playoff' && payload.kind !== 'shared') return null;
	if (!Array.isArray(payload.userIds)) return null;
	return {
		kind: payload.kind,
		auditRef: String(row.seq),
		userIds: payload.userIds.map(String),
		...(Array.isArray(payload.tiers)
			? {
					tiers: payload.tiers.map((tier: unknown) =>
						Array.isArray(tier) ? tier.map(String) : []
					)
				}
			: {})
	};
}

export type TieDecisionInput =
	| { kind: 'playoff'; tiers: readonly (readonly string[])[]; note: string }
	| { kind: 'shared'; note: string };

export type TieDecisionOutcome =
	| { ok: true; auditRef: number }
	| { ok: false; error: 'unknown_season' | 'not_in_review' | 'no_tie' | 'invalid_input' };

/**
 * Records the owner's decision on a top-3 tie as an audit entry that `finaliseSeason` later cites:
 * `shared` declares the tied players share the places (every tied player is covered); `playoff`
 * gives the result of the Lichess playoff as tiers, best first, which must list every tied player
 * exactly once. A decision about players who are not tied right now is refused.
 */
export function recordTieDecision(
	db: Db,
	seasonId: string,
	input: TieDecisionInput,
	actor: string,
	now: number = Date.now()
): TieDecisionOutcome {
	return db.transaction((tx): TieDecisionOutcome => {
		const loaded = loadSeason(tx, seasonId);
		if (!loaded) return { ok: false, error: 'unknown_season' };
		if (loaded.status !== 'review') return { ok: false, error: 'not_in_review' };
		const computed = seasonStandings(loaded.input);
		if (!computed.ok) return { ok: false, error: 'invalid_input' };
		const podium = seasonPodium(tx, loaded, computed.value);
		const tied = podium.ties.flatMap((t) => t.userIds);
		if (tied.length === 0) return { ok: false, error: 'no_tie' };
		const tiers = input.kind === 'playoff' ? input.tiers : null;
		if (tiers) {
			const listed = tiers.flat();
			const exact =
				listed.length === tied.length &&
				new Set(listed).size === listed.length &&
				tied.every((id) => listed.includes(id));
			if (!exact || tiers.some((tier) => tier.length === 0)) {
				return { ok: false, error: 'invalid_input' };
			}
		}
		const { seq } = audit(tx, {
			at: now,
			actor,
			action: TIE_DECISION_ACTION,
			target: seasonId,
			payload: {
				seasonId,
				kind: input.kind,
				userIds: tied,
				...(tiers ? { tiers } : {}),
				note: input.note
			}
		});
		return { ok: true, auditRef: seq };
	});
}

export type AwardOutcome =
	| { ok: true; rank: number; shared: boolean }
	| {
			ok: false;
			error:
				| 'unknown_season'
				| 'not_final'
				| 'invalid_input'
				| 'not_participant'
				| 'not_active'
				| 'lichess_flagged'
				| 'already_holds'
				| 'rank_taken'
				| 'rank_not_next';
	  };

/**
 * The explicit, audited award of a podium place after a revocation (D-11: nothing is ever promoted
 * automatically). Only after `final`; the player must be an ACTIVE participant, not flagged by
 * Lichess (`disabled`, `tosViolation`), without an active trophy; the place must be free (or, when `shared`, held only by shared trophies). Starts
 * and no worse than one place behind the active holders of better places (nobody is awarded 3rd
 * while 2nd is empty). Starts a new 180-day podium watch for the player.
 */
export function awardTrophy(
	db: Db,
	input: { seasonId: string; userId: string; rank: number; shared: boolean; reason: string },
	actor: string,
	now: number = Date.now()
): AwardOutcome {
	if (![1, 2, 3].includes(input.rank) || input.reason.trim() === '') {
		return { ok: false, error: 'invalid_input' };
	}
	return db.transaction((tx): AwardOutcome => {
		const row = tx.select().from(season).where(eq(season.id, input.seasonId)).get();
		if (!row) return { ok: false, error: 'unknown_season' };
		if (row.status !== 'final') return { ok: false, error: 'not_final' };
		const participant = tx
			.select({
				status: seasonParticipant.status,
				disabled: user.disabled,
				tosViolation: user.tosViolation
			})
			.from(seasonParticipant)
			.innerJoin(user, eq(user.lichessId, seasonParticipant.userId))
			.where(
				and(
					eq(seasonParticipant.seasonId, input.seasonId),
					eq(seasonParticipant.userId, input.userId)
				)
			)
			.get();
		if (!participant) return { ok: false, error: 'not_participant' };
		if (participant.status !== 'active') return { ok: false, error: 'not_active' };
		if (participant.disabled || participant.tosViolation) {
			return { ok: false, error: 'lichess_flagged' };
		}
		const active = tx
			.select()
			.from(trophy)
			.where(and(eq(trophy.seasonId, input.seasonId), isNull(trophy.revokedAt)))
			.all();
		if (active.some((t) => t.userId === input.userId)) {
			return { ok: false, error: 'already_holds' };
		}
		const holders = active.filter((t) => t.rank === input.rank);
		if (holders.some((t) => !t.shared || !input.shared)) {
			return { ok: false, error: 'rank_taken' };
		}
		// shared-rank aware: with two holders of 1st the next place is 3rd
		const ahead = active.filter((t) => t.rank < input.rank).length;
		if (input.rank > ahead + 1) return { ok: false, error: 'rank_not_next' };
		tx.insert(trophy)
			.values({
				id: crypto.randomUUID(),
				seasonId: input.seasonId,
				userId: input.userId,
				rank: input.rank,
				shared: input.shared,
				awardedAt: now
			})
			.run();
		const watch = {
			rank: input.rank,
			nextCheckAt: now + DAY_MS,
			watchUntil: now + PODIUM_WATCH_DAYS * DAY_MS,
			lastFlagState: null
		};
		tx.insert(podiumWatch)
			.values({ seasonId: input.seasonId, userId: input.userId, ...watch })
			.onConflictDoUpdate({
				target: [podiumWatch.seasonId, podiumWatch.userId],
				set: watch
			})
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'trophy.award',
			target: input.userId,
			payload: {
				seasonId: input.seasonId,
				rank: input.rank,
				shared: input.shared,
				reason: input.reason
			}
		});
		enqueueSeasonPurge(tx, `cf_purge:award:${input.seasonId}:${input.userId}:${now}`, now);
		return { ok: true, rank: input.rank, shared: input.shared };
	});
}
