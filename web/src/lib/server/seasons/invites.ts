import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { season, seasonInvite } from '../db/schema.ts';
import { ulid } from '../organizer/ids.ts';
import { audit } from '../standings/audit.ts';

/** The stored form of an invitation code: the code itself is never kept. */
export const hashInviteCode = (code: string): string =>
	createHash('sha256').update(code.trim()).digest('hex');

export const CreateInviteInput = z.object({
	seasonId: z.string().min(1),
	/** Null = unlimited uses. */
	maxUses: z.number().int().min(1).max(100_000).nullable().default(null),
	/** Null = never expires. */
	expiresAt: z.number().int().nullable().default(null)
});
export type CreateInviteInput = z.input<typeof CreateInviteInput>;

export type CreateInviteResult =
	| { ok: true; inviteId: string; /** Shown once; only its hash is stored. */ code: string }
	| { ok: false; error: 'invalid_input' | 'unknown_season' | 'season_final' | 'expired_already' };

/** 96 random bits as URL-safe text: the part after `/join/`. */
const newCode = (): string => randomBytes(12).toString('base64url');

export function createInvite(
	db: Db,
	input: CreateInviteInput,
	actor: string,
	now: number = Date.now()
): CreateInviteResult {
	const parsed = CreateInviteInput.safeParse(input);
	if (!parsed.success) return { ok: false, error: 'invalid_input' };
	const { seasonId, maxUses, expiresAt } = parsed.data;
	if (expiresAt !== null && expiresAt <= now) return { ok: false, error: 'expired_already' };
	return db.transaction((tx): CreateInviteResult => {
		const row = tx.select().from(season).where(eq(season.id, seasonId)).get();
		if (!row) return { ok: false, error: 'unknown_season' };
		if (row.status === 'final') return { ok: false, error: 'season_final' };
		const code = newCode();
		const inviteId = ulid(now);
		tx.insert(seasonInvite)
			.values({
				id: inviteId,
				seasonId,
				codeHash: hashInviteCode(code),
				maxUses,
				expiresAt,
				createdBy: actor,
				createdAt: now
			})
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'invite.create',
			target: inviteId,
			payload: { seasonId, inviteId, maxUses, expiresAt }
		});
		return { ok: true, inviteId, code };
	});
}

export type RevokeInviteResult =
	{ ok: true; changed: boolean } | { ok: false; error: 'unknown_invite' };

/**
 * Revokes an invitation (CAS on `revoked_at`); revoking twice is a no-op. Used seats stay used. The
 * reason (an admin's) goes into the same audit row as the revocation, which exists only if it changed.
 */
export function revokeInvite(
	db: Db,
	inviteId: string,
	actor: string,
	now: number = Date.now(),
	reason?: string
): RevokeInviteResult {
	return db.transaction((tx): RevokeInviteResult => {
		const row = tx.select().from(seasonInvite).where(eq(seasonInvite.id, inviteId)).get();
		if (!row) return { ok: false, error: 'unknown_invite' };
		const done = tx
			.update(seasonInvite)
			.set({ revokedAt: now })
			.where(and(eq(seasonInvite.id, inviteId), isNull(seasonInvite.revokedAt)))
			.run();
		if (done.changes !== 1) return { ok: true, changed: false };
		audit(tx, {
			at: now,
			actor,
			action: 'invite.revoke',
			target: inviteId,
			payload: {
				seasonId: row.seasonId,
				inviteId,
				uses: row.uses,
				...(reason === undefined ? {} : { reason })
			}
		});
		return { ok: true, changed: true };
	});
}

export type InviteState = 'active' | 'revoked' | 'expired' | 'exhausted';

export interface InviteListing {
	id: string;
	maxUses: number | null;
	uses: number;
	expiresAt: number | null;
	revokedAt: number | null;
	createdBy: string;
	createdAt: number;
	state: InviteState;
}

/** The season's invitations, newest first. The code is never returned: it is unrecoverable. */
export function listInvites(db: Db, seasonId: string, now: number): InviteListing[] {
	return db
		.select()
		.from(seasonInvite)
		.where(eq(seasonInvite.seasonId, seasonId))
		.orderBy(desc(seasonInvite.createdAt), desc(seasonInvite.id))
		.all()
		.map((row) => ({
			id: row.id,
			maxUses: row.maxUses,
			uses: row.uses,
			expiresAt: row.expiresAt,
			revokedAt: row.revokedAt,
			createdBy: row.createdBy,
			createdAt: row.createdAt,
			state:
				row.revokedAt !== null
					? 'revoked'
					: row.expiresAt !== null && row.expiresAt <= now
						? 'expired'
						: row.maxUses !== null && row.uses >= row.maxUses
							? 'exhausted'
							: 'active'
		}));
}
