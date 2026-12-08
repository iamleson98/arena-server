import { and, desc, eq, gt, isNull, lte, or } from 'drizzle-orm';
import type { Db } from '#lib/server/db/connection.js';
import { announcement } from '#lib/server/db/schema.js';
import { audit } from '#lib/server/standings/audit.js';

export type AnnouncementState = 'scheduled' | 'active' | 'ended';

export type AnnouncementRow = {
	id: string;
	textVi: string;
	textEn: string;
	startsAt: number;
	endsAt: number | null;
	teamPm: boolean;
	state: AnnouncementState;
};

const LIST_MAX = 100;

export const stateOf = (
	row: { startsAt: number; endsAt: number | null },
	now: number
): AnnouncementState => {
	if (row.startsAt > now) return 'scheduled';
	if (row.endsAt !== null && row.endsAt <= now) return 'ended';
	return 'active';
};

/** Every announcement, newest first: scheduled, active and past. */
export function listAnnouncements(db: Db, now: number): AnnouncementRow[] {
	return db
		.select()
		.from(announcement)
		.orderBy(desc(announcement.startsAt), desc(announcement.id))
		.limit(LIST_MAX)
		.all()
		.map((row) => ({
			id: row.id,
			textVi: row.textVi,
			textEn: row.textEn,
			startsAt: row.startsAt,
			endsAt: row.endsAt,
			teamPm: row.outboxId !== null,
			state: stateOf(row, now)
		}));
}

/**
 * Ends an announcement that is showing: `ends_at = now`, audited in the same transaction. A
 * compare-and-set on "still showing", so a second click (or a second admin) changes nothing.
 */
export function endAnnouncementNow(db: Db, actor: string, id: string, now: number): boolean {
	return db.transaction((tx) => {
		const result = tx
			.update(announcement)
			.set({ endsAt: now })
			.where(
				and(
					eq(announcement.id, id),
					lte(announcement.startsAt, now),
					or(isNull(announcement.endsAt), gt(announcement.endsAt, now))
				)
			)
			.run();
		if (result.changes === 0) return false;
		audit(tx, {
			at: now,
			actor,
			action: 'announcement.end',
			target: id,
			payload: { endsAt: now }
		});
		return true;
	});
}
