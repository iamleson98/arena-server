import { and, desc, eq, gt, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { announcement, outbox } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import type { LichessClient } from '../lichess/client.ts';
import { ORGANIZER_PRIORITY } from '../organizer/config.ts';
import { ulid } from '../organizer/ids.ts';
import { audit } from '../standings/audit.ts';
import { enqueueOutbox, type OutboxHandler } from '../sync/outbox.ts';

export const TEAM_PM_KIND = 'team_pm';
export const ANNOUNCEMENT_TEXT_MAX = 500;
/** At most one team message per hour (Lichess limits private messages; members dislike spam). */
export const TEAM_PM_MIN_INTERVAL_MS = 3_600_000;
const CACHE_MS = 60_000;
const ACTIVE_MAX = 10;

export const CreateAnnouncementInput = z.object({
	textVi: z.string().trim().min(1).max(ANNOUNCEMENT_TEXT_MAX),
	textEn: z.string().trim().min(1).max(ANNOUNCEMENT_TEXT_MAX),
	/** Default: now. */
	startsAt: z.number().int().optional(),
	endsAt: z.number().int().nullable().default(null),
	sendTeamPm: z.boolean().default(false),
	/** Required with `sendTeamPm`: the Lichess team that receives the message. */
	teamId: z
		.string()
		.regex(/^[A-Za-z0-9_-]{1,64}$/)
		.optional()
});
export type CreateAnnouncementInput = z.input<typeof CreateAnnouncementInput>;

export type CreateAnnouncementResult =
	| { ok: true; announcementId: string; outboxQueued: boolean }
	| {
			ok: false;
			error: 'invalid_input' | 'invalid_window' | 'team_required';
	  }
	| { ok: false; error: 'rate_limited'; retryAt: number };

const caches = new WeakMap<Db, { at: number; rows: ActiveAnnouncement[] }>();

/**
 * Creates an announcement banner and, with `sendTeamPm`, an outbox row (`team_pm`, dedupe key per
 * announcement) that the registered handler sends through the organizer lane. Messages are rate
 * limited to one per hour across all announcements; everything is audited in one transaction.
 */
export function createAnnouncement(
	db: Db,
	input: CreateAnnouncementInput,
	actor: string,
	now: number = Date.now()
): CreateAnnouncementResult {
	const parsed = CreateAnnouncementInput.safeParse(input);
	if (!parsed.success) return { ok: false, error: 'invalid_input' };
	const data = parsed.data;
	const startsAt = data.startsAt ?? now;
	if (data.endsAt !== null && (data.endsAt <= startsAt || data.endsAt <= now)) {
		return { ok: false, error: 'invalid_window' };
	}
	if (data.sendTeamPm && data.teamId === undefined) return { ok: false, error: 'team_required' };
	const result = db.transaction((tx): CreateAnnouncementResult => {
		const id = ulid(now);
		let outboxId: string | null = null;
		if (data.sendTeamPm && data.teamId !== undefined) {
			const last = tx
				.select({ createdAt: outbox.createdAt })
				.from(outbox)
				.where(
					and(
						eq(outbox.kind, TEAM_PM_KIND),
						gt(outbox.createdAt, now - TEAM_PM_MIN_INTERVAL_MS)
					)
				)
				.orderBy(desc(outbox.createdAt))
				.get();
			if (last)
				return {
					ok: false,
					error: 'rate_limited',
					retryAt: last.createdAt + TEAM_PM_MIN_INTERVAL_MS
				};
			const dedupeKey = `${TEAM_PM_KIND}:${id}`;
			enqueueOutbox(
				tx,
				{
					kind: TEAM_PM_KIND,
					payload: { teamId: data.teamId, message: `${data.textVi}\n\n${data.textEn}` },
					dedupeKey
				},
				now
			);
			outboxId =
				tx
					.select({ id: outbox.id })
					.from(outbox)
					.where(eq(outbox.dedupeKey, dedupeKey))
					.get()?.id ?? null;
		}
		tx.insert(announcement)
			.values({
				id,
				textVi: data.textVi,
				textEn: data.textEn,
				startsAt,
				endsAt: data.endsAt,
				authorId: actor,
				outboxId,
				createdAt: now
			})
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'announcement.create',
			target: id,
			payload: {
				announcementId: id,
				startsAt,
				endsAt: data.endsAt,
				teamPm: outboxId !== null
			}
		});
		return { ok: true, announcementId: id, outboxQueued: outboxId !== null };
	});
	if (result.ok) caches.delete(db);
	return result;
}

export interface ActiveAnnouncement {
	id: string;
	textVi: string;
	textEn: string;
	startsAt: number;
	endsAt: number | null;
}

/** Announcements in force at `now`, newest first; public, so cached for 60 s per database. */
export function listActive(db: Db, now: number): ActiveAnnouncement[] {
	const cached = caches.get(db);
	if (cached && now >= cached.at && now - cached.at < CACHE_MS) return cached.rows;
	const rows = db
		.select({
			id: announcement.id,
			textVi: announcement.textVi,
			textEn: announcement.textEn,
			startsAt: announcement.startsAt,
			endsAt: announcement.endsAt
		})
		.from(announcement)
		.where(
			and(
				lte(announcement.startsAt, now),
				or(isNull(announcement.endsAt), gt(announcement.endsAt, now))
			)
		)
		.orderBy(desc(announcement.startsAt), desc(announcement.id))
		.limit(ACTIVE_MAX)
		.all();
	caches.set(db, { at: now, rows });
	return rows;
}

const TeamPmPayload = z.object({
	teamId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
	message: z
		.string()
		.min(1)
		.max(2 * ANNOUNCEMENT_TEXT_MAX + 2)
});

/**
 * Outbox handler of `team_pm`: pm-all through the organizer token and the single request lane.
 * Fails (and so retries) when Lichess refuses; a crash between the send and the `done` mark can
 * send twice, which is the price of an outbox without a Lichess-side idempotency key.
 */
export function teamPmHandler(client: LichessClient): OutboxHandler {
	return async (payload) => {
		const parsed = TeamPmPayload.safeParse(payload);
		if (!parsed.success) {
			// A malformed row can never succeed: report it once instead of retrying forever.
			logger.error('team_pm outbox row has an invalid payload');
			return;
		}
		const ok = await client.pmAll(parsed.data.teamId, parsed.data.message, {
			priority: ORGANIZER_PRIORITY
		});
		if (!ok) throw new Error('Lichess answered ok=false to pm-all');
	};
}

/** Registers every outbox handler of this module; the orchestrator calls it when wiring the runtime. */
export function registerParticipationHandlers(
	registry: { register(kind: string, handler: OutboxHandler): void },
	client: LichessClient
): void {
	registry.register(TEAM_PM_KIND, teamPmHandler(client));
}
