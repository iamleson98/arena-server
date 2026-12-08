import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { sponsor, sponsorStat } from '../db/schema.ts';
import { addressKey } from '../auth/ip.ts';

/** Most ids one beacon may carry (one per sponsor shown); a longer list is ignored. */
export const MAX_BEACON_IDS = 8;
/** Upper bound of the dedupe sets: past it new visitors are not counted (the figures are estimates). */
const MAX_SEEN = 200_000;
/**
 * The same bound per sponsor: a visitor key is a hash of the address (an IPv6 /64 or an IPv4), so
 * a client rotating addresses can fill a set; with a cap per sponsor it can only freeze the counting
 * of the sponsor it hammers, never the global one.
 */
export const MAX_SEEN_PER_SPONSOR = 20_000;

export interface DailyCount {
	sponsorId: string;
	/** UTC date, `YYYY-MM-DD`. */
	day: string;
	clicks: number;
	impressions: number;
}

export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * In-memory click and impression counters. A visitor is the HMAC of its address under a random
 * salt that exists for one UTC day only: it is never stored, logged or reused, so a counter
 * never says who. Each (sponsor, visitor, day) counts once per kind; `drain` hands the totals to
 * the flush job. Everything here is an estimate, labelled as such wherever it is shown.
 */
export class SponsorStats {
	private saltDay = '';
	private salt: Buffer = randomBytes(32);
	private seen = new Map<string, Set<string>>();
	private counts = new Map<string, DailyCount>();
	private seenSize = 0;
	private seenBySponsor = new Map<string, number>();

	/** Rotates the salt on the first request of a UTC day and forgets the previous day's visitors. */
	private rotate(day: string): void {
		if (day === this.saltDay) return;
		this.saltDay = day;
		this.salt = randomBytes(32);
		this.seen = new Map();
		this.seenSize = 0;
		this.seenBySponsor = new Map();
	}

	/** The visitor key of a raw address for today, or null when the address is not usable. */
	visitor(address: string | null, now: number): string | null {
		const key = address ? addressKey(address) : null;
		if (!key) return null;
		this.rotate(utcDay(now));
		return createHmac('sha256', this.salt).update(key).digest('hex').slice(0, 32);
	}

	private first(kind: 'c' | 'i', sponsorId: string, visitor: string, day: string): boolean {
		const set = this.seen.get(day) ?? new Set<string>();
		const entry = `${kind}:${sponsorId}:${visitor}`;
		const ofSponsor = this.seenBySponsor.get(sponsorId) ?? 0;
		if (set.has(entry) || this.seenSize >= MAX_SEEN || ofSponsor >= MAX_SEEN_PER_SPONSOR) {
			return false;
		}
		set.add(entry);
		this.seenBySponsor.set(sponsorId, ofSponsor + 1);
		this.seen.set(day, set);
		this.seenSize += 1;
		return true;
	}

	private bump(sponsorId: string, day: string, field: 'clicks' | 'impressions'): void {
		const key = `${day}|${sponsorId}`;
		const row = this.counts.get(key) ?? { sponsorId, day, clicks: 0, impressions: 0 };
		row[field] += 1;
		this.counts.set(key, row);
	}

	/** Counts a click once per (sponsor, visitor, day); returns whether it was new. */
	click(sponsorId: string, visitor: string, now: number): boolean {
		const day = utcDay(now);
		this.rotate(day);
		if (!this.first('c', sponsorId, visitor, day)) return false;
		this.bump(sponsorId, day, 'clicks');
		return true;
	}

	/** Counts an impression once per (sponsor, visitor, day); returns how many were new. */
	impressions(sponsorIds: readonly string[], visitor: string, now: number): number {
		const day = utcDay(now);
		this.rotate(day);
		let added = 0;
		for (const sponsorId of new Set(sponsorIds)) {
			if (!this.first('i', sponsorId, visitor, day)) continue;
			this.bump(sponsorId, day, 'impressions');
			added += 1;
		}
		return added;
	}

	/** Removes and returns the pending totals. */
	drain(): DailyCount[] {
		const rows = [...this.counts.values()];
		this.counts = new Map();
		return rows;
	}

	/** Puts drained totals back (a failed flush), merging with what arrived meanwhile. */
	restore(rows: readonly DailyCount[]): void {
		for (const row of rows) {
			const key = `${row.day}|${row.sponsorId}`;
			const current = this.counts.get(key);
			if (current) {
				current.clicks += row.clicks;
				current.impressions += row.impressions;
			} else this.counts.set(key, { ...row });
		}
	}

	pending(): number {
		return this.counts.size;
	}
}

/**
 * Adds the pending totals to `sponsor_stat` (one row per sponsor and UTC day) in one short
 * transaction. Idempotent: the totals leave memory when drained, so a second call finds nothing;
 * a failed transaction puts them back. Counters of a sponsor that no longer exists are dropped.
 */
export function flushSponsorStats(db: Db, stats: SponsorStats): { rows: number } {
	const drained = stats.drain();
	if (drained.length === 0) return { rows: 0 };
	try {
		return db.transaction((tx) => {
			const known = new Set(
				tx
					.select({ id: sponsor.id })
					.from(sponsor)
					.all()
					.map((s) => s.id)
			);
			let rows = 0;
			for (const row of drained) {
				if (!known.has(row.sponsorId)) continue;
				tx.insert(sponsorStat)
					.values(row)
					.onConflictDoUpdate({
						target: [sponsorStat.sponsorId, sponsorStat.day],
						set: {
							clicks: sql`${sponsorStat.clicks} + excluded.clicks`,
							impressions: sql`${sponsorStat.impressions} + excluded.impressions`
						}
					})
					.run();
				rows += 1;
			}
			return { rows };
		});
	} catch (error) {
		stats.restore(drained);
		throw error;
	}
}
