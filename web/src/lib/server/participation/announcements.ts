import { and, desc, gt, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { announcement } from '../db/schema.ts';
import { ulid } from '../db/ids.ts';
import { audit } from '../standings/audit.ts';

export const ANNOUNCEMENT_TEXT_MAX = 500;
const CACHE_MS = 60_000;
const ACTIVE_MAX = 10;

export const CreateAnnouncementInput = z.object({
	textVi: z.string().trim().min(1).max(ANNOUNCEMENT_TEXT_MAX),
	textEn: z.string().trim().min(1).max(ANNOUNCEMENT_TEXT_MAX),
	/** Default: now. */
	startsAt: z.number().int().optional(),
	endsAt: z.number().int().nullable().default(null)
});
export type CreateAnnouncementInput = z.input<typeof CreateAnnouncementInput>;

export type CreateAnnouncementResult =
	{ ok: true; announcementId: string } | { ok: false; error: 'invalid_input' | 'invalid_window' };

const caches = new WeakMap<Db, { at: number; rows: ActiveAnnouncement[] }>();

/** Creates an announcement banner, audited in the same transaction. */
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
	const result = db.transaction((tx): CreateAnnouncementResult => {
		const id = ulid(now);
		tx.insert(announcement)
			.values({
				id,
				textVi: data.textVi,
				textEn: data.textEn,
				startsAt,
				endsAt: data.endsAt,
				authorId: actor,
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
				endsAt: data.endsAt
			}
		});
		return { ok: true, announcementId: id };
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
