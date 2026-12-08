import { and, desc, eq, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { rulesVersion, seasonParticipant, user } from '../db/schema.ts';
import { userActor } from '../db/ids.ts';
import { audit } from '../standings/audit.ts';
import type { Conn } from '../sync/state.ts';

export type RulesRow = typeof rulesVersion.$inferSelect;

const RULES_TEXT_MAX = 200_000;
const CHANGELOG_MAX = 2000;

export const PublishRulesInput = z.object({
	textVi: z.string().trim().min(1).max(RULES_TEXT_MAX),
	textEn: z.string().trim().min(1).max(RULES_TEXT_MAX),
	changelog: z.string().trim().max(CHANGELOG_MAX).default(''),
	effectiveAt: z.number().int(),
	/** A material change needs every participant to accept again. */
	material: z.boolean().default(false)
});
export type PublishRulesInput = z.input<typeof PublishRulesInput>;

export type PublishRulesResult =
	| { ok: true; version: string }
	| {
			ok: false;
			error: 'invalid_input' | 'backdated' | 'older_than_current' | 'changelog_required';
			issues?: string[];
	  };

const NUMBER = /^v(\d+)$/;
/** The sequence number of a version string (`v7` is 7); 0 for anything else. */
export const versionNumber = (version: string | null): number => {
	const match = version === null ? null : NUMBER.exec(version);
	return match ? Number(match[1]) : 0;
};

/**
 * Publishes the next rules version (`v1`, `v2`, ...). Prospective only: `effectiveAt` may not be
 * before `now` nor before the effective time of an earlier version, so history never changes.
 */
export function publishRulesVersion(
	db: Db,
	input: PublishRulesInput,
	actor: string,
	now: number = Date.now()
): PublishRulesResult {
	const parsed = PublishRulesInput.safeParse(input);
	if (!parsed.success) {
		return {
			ok: false,
			error: 'invalid_input',
			issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
		};
	}
	const data = parsed.data;
	if (data.effectiveAt < now) return { ok: false, error: 'backdated' };
	if (data.material && data.changelog === '') return { ok: false, error: 'changelog_required' };
	return db.transaction((tx): PublishRulesResult => {
		const latest = tx
			.select({ effectiveAt: sql<number>`max(${rulesVersion.effectiveAt})` })
			.from(rulesVersion)
			.get();
		if (latest?.effectiveAt != null && data.effectiveAt < latest.effectiveAt) {
			return { ok: false, error: 'older_than_current' };
		}
		const highest = tx
			.select({ version: rulesVersion.version })
			.from(rulesVersion)
			.all()
			.reduce((max, row) => Math.max(max, versionNumber(row.version)), 0);
		const version = `v${highest + 1}`;
		tx.insert(rulesVersion)
			.values({
				version,
				textVi: data.textVi,
				textEn: data.textEn,
				changelog: data.changelog,
				effectiveAt: data.effectiveAt,
				material: data.material
			})
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'rules.publish',
			target: version,
			payload: { version, effectiveAt: data.effectiveAt, material: data.material }
		});
		return { ok: true, version };
	});
}

/** The rules in force at `now`: the latest version already effective (null before the first). */
export function getCurrentRules(conn: Conn, now: number): RulesRow | null {
	const rows = conn
		.select()
		.from(rulesVersion)
		.where(lte(rulesVersion.effectiveAt, now))
		.orderBy(desc(rulesVersion.effectiveAt))
		.all();
	// Equal effective times resolve to the higher version number.
	return (
		rows.sort(
			(a, b) =>
				b.effectiveAt - a.effectiveAt || versionNumber(b.version) - versionNumber(a.version)
		)[0] ?? null
	);
}

/** True when a material version newer than the one the participant accepted is in force. */
export function needsReacceptance(
	conn: Conn,
	participant: { rulesVersionAccepted: string | null },
	now: number
): boolean {
	const accepted = versionNumber(participant.rulesVersionAccepted);
	return conn
		.select({ version: rulesVersion.version })
		.from(rulesVersion)
		.where(and(eq(rulesVersion.material, true), lte(rulesVersion.effectiveAt, now)))
		.all()
		.some((row) => versionNumber(row.version) > accepted);
}

/**
 * Inside a transaction: the account accepts `version` (already checked to be current) on its own
 * row (`user.rules_version`, which the play ticket checks). A compare-and-set on the version, so a
 * repeat changes nothing; the caller audits. `null` when there is no such user.
 */
export function recordAccountAcceptance(
	tx: Conn,
	userId: number,
	version: string,
	now: number
): { changed: boolean; previous: string | null } | null {
	const row = tx
		.select({ previous: user.rulesVersion })
		.from(user)
		.where(eq(user.id, userId))
		.get();
	if (!row) return null;
	const updated = tx
		.update(user)
		.set({ rulesVersion: version, rulesAcceptedAt: now })
		.where(and(eq(user.id, userId), sql`${user.rulesVersion} IS NOT ${version}`))
		.run();
	return { changed: updated.changes === 1, previous: row.previous };
}

export type AcceptPlatformRulesResult =
	{ ok: true; changed: boolean } | { ok: false; error: 'not_current' | 'unknown_user' };

/**
 * An account accepts the rules in force (the version it was shown) outside any season: what play
 * needs after a material change (`/play/rules`). One transaction with its audit row; a repeat is
 * a no-op.
 */
export function acceptPlatformRules(
	db: Db,
	userId: number,
	version: string,
	now: number
): AcceptPlatformRulesResult {
	return db.transaction((tx): AcceptPlatformRulesResult => {
		const current = getCurrentRules(tx, now);
		if (!current || current.version !== version) return { ok: false, error: 'not_current' };
		const account = recordAccountAcceptance(tx, userId, current.version, now);
		if (!account) return { ok: false, error: 'unknown_user' };
		if (!account.changed) return { ok: true, changed: false };
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'rules.accept',
			target: userActor(userId),
			payload: { seasonId: null, version: current.version, previous: account.previous }
		});
		return { ok: true, changed: true };
	});
}

export type AcceptRulesResult =
	| { ok: true; changed: boolean }
	| { ok: false; error: 'not_participant' | 'not_current' | 'not_active' };

/**
 * Records that a participant accepted the current rules (version and time), on the participant
 * row and on the account (so play is unblocked too); a repeat is a no-op.
 */
export function acceptRules(
	db: Db,
	input: { seasonId: string; userId: number; version: string },
	now: number
): AcceptRulesResult {
	return db.transaction((tx): AcceptRulesResult => {
		const current = getCurrentRules(tx, now);
		if (!current || current.version !== input.version)
			return { ok: false, error: 'not_current' };
		const where = and(
			eq(seasonParticipant.seasonId, input.seasonId),
			eq(seasonParticipant.userId, input.userId)
		);
		const row = tx.select().from(seasonParticipant).where(where).get();
		if (!row) return { ok: false, error: 'not_participant' };
		if (row.status !== 'pending' && row.status !== 'active')
			return { ok: false, error: 'not_active' };
		const participantChanged = row.rulesVersionAccepted !== current.version;
		if (participantChanged) {
			tx.update(seasonParticipant)
				.set({ rulesVersionAccepted: current.version, rulesAcceptedAt: now })
				.where(where)
				.run();
		}
		const account = recordAccountAcceptance(tx, input.userId, current.version, now);
		if (!participantChanged && !account?.changed) return { ok: true, changed: false };
		audit(tx, {
			at: now,
			actor: userActor(input.userId),
			action: 'rules.accept',
			target: userActor(input.userId),
			payload: {
				seasonId: input.seasonId,
				version: current.version,
				previous: row.rulesVersionAccepted,
				accountPrevious: account?.previous ?? null
			}
		});
		return { ok: true, changed: true };
	});
}
