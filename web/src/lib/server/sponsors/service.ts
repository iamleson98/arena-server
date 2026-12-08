import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { SPONSOR_TIERS, sponsor, sponsorStat } from '../db/schema.ts';
import { ulid } from '../organizer/ids.ts';
import { audit } from '../standings/audit.ts';
import { enqueueSponsorPurge } from '../standings/purge.ts';
import { utcDay } from './stats.ts';
import {
	checkLinkUrl,
	sponsorInputSchema,
	sponsorPatchSchema,
	type Currency,
	type SponsorInput,
	type SponsorPatch
} from './validation.ts';

type SponsorTier = (typeof SPONSOR_TIERS)[number];
type Row = typeof sponsor.$inferSelect;

/** The public list is cached in memory for this long; any mutation in this process drops it. */
export const PUBLIC_CACHE_MS = 60_000;
export const STATS_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type SponsorErrorCode = 'invalid' | 'not_found' | 'has_stats' | 'bad_order';

export class SponsorError extends Error {
	constructor(
		readonly code: SponsorErrorCode,
		readonly issues: ReadonlyArray<{ path: string; message: string }> = []
	) {
		super(`sponsor: ${code}`);
		this.name = 'SponsorError';
	}
}

export interface Logo {
	hash: string;
	ext: 'png' | 'webp';
}

export type SponsorStatus = 'live' | 'scheduled' | 'expired' | 'inactive';

export interface SponsorDay {
	day: string;
	clicks: number;
	/** An estimate: one per visitor per day, see D-14. */
	impressions: number;
}

export interface AdminSponsor {
	id: string;
	name: string;
	tier: SponsorTier;
	blurbVi: string;
	blurbEn: string;
	logo: Logo | null;
	linkUrl: string;
	/** Optional sponsorship amount in the currency's smallest unit; private unless `showAmount`. */
	amount: number | null;
	currency: Currency;
	showAmount: boolean;
	/** The link's host decoded for display, so a lookalike (punycode) host is visible as such. */
	displayHost: string;
	idn: boolean;
	startsAt: number | null;
	endsAt: number | null;
	active: boolean;
	sortOrder: number;
	createdAt: number;
	updatedAt: number;
	status: SponsorStatus;
	totals: { clicks: number; impressions: number };
	daily: SponsorDay[];
}

/** Sum of the amounts per currency: of the active sponsors and of all of them. */
export interface MoneyTotal {
	currency: Currency;
	active: number;
	all: number;
}

export interface AdminList {
	sponsors: AdminSponsor[];
	moneyTotals: MoneyTotal[];
}

/** What the home page may know: no link (it goes through `/r/{id}`), no window, no counters. */
export interface PublicSponsor {
	id: string;
	name: string;
	tier: SponsorTier;
	blurbVi: string;
	blurbEn: string;
	logoUrl: string | null;
	href: string;
	/** Present only when the owner chose to show it (`showAmount` and an amount). */
	amount?: number;
	currency?: Currency;
}

export type PublicSponsors = Record<SponsorTier, PublicSponsor[]>;

const toLogo = (row: Row): Logo | null =>
	row.mediaHash && (row.mediaExt === 'png' || row.mediaExt === 'webp')
		? { hash: row.mediaHash, ext: row.mediaExt }
		: null;

const statusOf = (row: Row, now: number): SponsorStatus => {
	if (!row.active) return 'inactive';
	if (row.startsAt !== null && row.startsAt > now) return 'scheduled';
	if (row.endsAt !== null && row.endsAt <= now) return 'expired';
	return 'live';
};

const withinWindow = (now: number) =>
	and(
		eq(sponsor.active, true),
		sql`(${sponsor.startsAt} IS NULL OR ${sponsor.startsAt} <= ${now})`,
		sql`(${sponsor.endsAt} IS NULL OR ${sponsor.endsAt} > ${now})`
	);

function parse<T>(
	result:
		| { success: true; data: T }
		| { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } }
): T {
	if (result.success) return result.data;
	throw new SponsorError(
		'invalid',
		result.error.issues.map((issue) => ({
			path: issue.path.map(String).join('.'),
			message: issue.message
		}))
	);
}

const cache = new WeakMap<Db, { at: number; value: PublicSponsors }>();

/** Drops the cached public list of this process; called after every committed mutation. */
export const invalidatePublicCache = (db: Db): void => {
	cache.delete(db);
};

const requireActor = (actor: string): void => {
	if (!actor) throw new SponsorError('invalid', [{ path: 'actor', message: 'required' }]);
};

const load = (db: Pick<Db, 'select'>, id: string): Row | undefined =>
	db.select().from(sponsor).where(eq(sponsor.id, id)).get();

/** Fields as stored, for the audit payload (no secret lives here). */
const snapshot = (row: Row) => ({
	name: row.name,
	tier: row.tier,
	blurbVi: row.blurbVi,
	blurbEn: row.blurbEn,
	logo: row.mediaHash ? `${row.mediaHash}.${row.mediaExt}` : null,
	linkUrl: row.linkUrl,
	startsAt: row.startsAt,
	endsAt: row.endsAt,
	active: row.active,
	sortOrder: row.sortOrder,
	amount: row.amount,
	currency: row.currency,
	showAmount: row.showAmount
});

/** Creates a sponsor and its audit row in one transaction. */
export function createSponsor(
	db: Db,
	actor: string,
	input: SponsorInput,
	now: number = Date.now()
): { id: string } {
	requireActor(actor);
	const data = parse(sponsorInputSchema.safeParse(input));
	const id = ulid(now);
	db.transaction((tx) => {
		const row: Row = {
			id,
			name: data.name,
			tier: data.tier,
			blurbVi: data.blurbVi,
			blurbEn: data.blurbEn,
			mediaHash: data.logo?.hash ?? null,
			mediaExt: data.logo?.ext ?? null,
			linkUrl: data.linkUrl,
			startsAt: data.startsAt,
			endsAt: data.endsAt,
			active: data.active,
			sortOrder: data.sortOrder,
			amount: data.amount,
			currency: data.currency,
			showAmount: data.showAmount,
			createdAt: now,
			updatedAt: now
		};
		tx.insert(sponsor).values(row).run();
		audit(tx, { at: now, actor, action: 'sponsor.create', target: id, payload: snapshot(row) });
		enqueueSponsorPurge(tx, now);
	});
	invalidatePublicCache(db);
	return { id };
}

/** Changes the fields present in `patch`; no audit row and no write when nothing differs. */
export function updateSponsor(
	db: Db,
	actor: string,
	id: string,
	patch: SponsorPatch,
	now: number = Date.now()
): { changed: boolean } {
	requireActor(actor);
	const data = parse(sponsorPatchSchema.safeParse(patch));
	const changed = db.transaction((tx) => {
		const current = load(tx, id);
		if (!current) throw new SponsorError('not_found');
		const next: Row = {
			...current,
			name: data.name ?? current.name,
			tier: data.tier ?? current.tier,
			blurbVi: data.blurbVi ?? current.blurbVi,
			blurbEn: data.blurbEn ?? current.blurbEn,
			linkUrl: data.linkUrl ?? current.linkUrl,
			startsAt: data.startsAt === undefined ? current.startsAt : data.startsAt,
			endsAt: data.endsAt === undefined ? current.endsAt : data.endsAt,
			active: data.active ?? current.active,
			sortOrder: data.sortOrder ?? current.sortOrder,
			amount: data.amount === undefined ? current.amount : data.amount,
			currency: data.currency ?? current.currency,
			showAmount: data.showAmount ?? current.showAmount
		};
		if (data.logo !== undefined) {
			next.mediaHash = data.logo?.hash ?? null;
			next.mediaExt = data.logo?.ext ?? null;
		}
		if (next.startsAt !== null && next.endsAt !== null && next.endsAt <= next.startsAt)
			throw new SponsorError('invalid', [{ path: 'endsAt', message: 'window_order' }]);
		if (next.showAmount && next.amount === null)
			throw new SponsorError('invalid', [{ path: 'showAmount', message: 'amount_required' }]);
		const before = snapshot(current);
		const after = snapshot(next);
		const diff = Object.fromEntries(
			(Object.keys(after) as Array<keyof typeof after>)
				.filter((key) => before[key] !== after[key])
				.map((key) => [key, { from: before[key], to: after[key] }])
		);
		if (Object.keys(diff).length === 0) return false;
		tx.update(sponsor)
			.set({
				name: next.name,
				tier: next.tier,
				blurbVi: next.blurbVi,
				blurbEn: next.blurbEn,
				mediaHash: next.mediaHash,
				mediaExt: next.mediaExt,
				linkUrl: next.linkUrl,
				startsAt: next.startsAt,
				endsAt: next.endsAt,
				active: next.active,
				sortOrder: next.sortOrder,
				amount: next.amount,
				currency: next.currency,
				showAmount: next.showAmount,
				updatedAt: now
			})
			.where(eq(sponsor.id, id))
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'sponsor.update',
			target: id,
			payload: { changes: diff }
		});
		enqueueSponsorPurge(tx, now);
		return true;
	});
	if (changed) invalidatePublicCache(db);
	return { changed };
}

/** Compare-and-set of `active`; returns false (no audit) when it already had that value. */
export function setActive(
	db: Db,
	actor: string,
	id: string,
	active: boolean,
	now: number = Date.now()
): boolean {
	requireActor(actor);
	const changed = db.transaction((tx) => {
		if (!load(tx, id)) throw new SponsorError('not_found');
		const result = tx
			.update(sponsor)
			.set({ active, updatedAt: now })
			.where(and(eq(sponsor.id, id), eq(sponsor.active, !active)))
			.run();
		if (result.changes === 0) return false;
		audit(tx, { at: now, actor, action: 'sponsor.active', target: id, payload: { active } });
		enqueueSponsorPurge(tx, now);
		return true;
	});
	if (changed) invalidatePublicCache(db);
	return changed;
}

/** Sets `sort_order` to the position in `ids` (every id must exist, none twice). */
export function reorder(
	db: Db,
	actor: string,
	ids: readonly string[],
	now: number = Date.now()
): boolean {
	requireActor(actor);
	if (new Set(ids).size !== ids.length) throw new SponsorError('bad_order');
	const changed = db.transaction((tx) => {
		const rows = tx
			.select()
			.from(sponsor)
			.where(inArray(sponsor.id, [...ids]))
			.all();
		if (rows.length !== ids.length) throw new SponsorError('bad_order');
		const byId = new Map(rows.map((row) => [row.id, row]));
		let moved = 0;
		ids.forEach((sponsorId, position) => {
			if (byId.get(sponsorId)!.sortOrder === position) return;
			tx.update(sponsor)
				.set({ sortOrder: position, updatedAt: now })
				.where(eq(sponsor.id, sponsorId))
				.run();
			moved += 1;
		});
		if (moved === 0) return false;
		audit(tx, { at: now, actor, action: 'sponsor.reorder', payload: { order: [...ids] } });
		enqueueSponsorPurge(tx, now);
		return true;
	});
	if (changed) invalidatePublicCache(db);
	return changed;
}

/**
 * Soft delete: the sponsor is hidden (`active = 0`) and its figures stay. `hard: true` removes
 * the row, allowed only for a sponsor that never has a counter row (never shown or clicked). An
 * admin's `reason` is part of the same audit row as the deletion.
 */
export function deleteSponsor(
	db: Db,
	actor: string,
	id: string,
	options: { hard?: boolean; now?: number; reason?: string } = {}
): boolean {
	requireActor(actor);
	const { hard = false, now = Date.now(), reason } = options;
	const why = reason === undefined ? {} : { reason };
	const changed = db.transaction((tx) => {
		const current = load(tx, id);
		if (!current) throw new SponsorError('not_found');
		if (hard) {
			const counted = tx
				.select({ day: sponsorStat.day })
				.from(sponsorStat)
				.where(eq(sponsorStat.sponsorId, id))
				.limit(1)
				.get();
			if (counted) throw new SponsorError('has_stats');
			tx.delete(sponsor).where(eq(sponsor.id, id)).run();
			audit(tx, {
				at: now,
				actor,
				action: 'sponsor.delete',
				target: id,
				payload: { mode: 'hard', name: current.name, ...why }
			});
			enqueueSponsorPurge(tx, now);
			return true;
		}
		const result = tx
			.update(sponsor)
			.set({ active: false, updatedAt: now })
			.where(and(eq(sponsor.id, id), eq(sponsor.active, true)))
			.run();
		if (result.changes === 0) return false;
		audit(tx, {
			at: now,
			actor,
			action: 'sponsor.delete',
			target: id,
			payload: { mode: 'soft', name: current.name, ...why }
		});
		enqueueSponsorPurge(tx, now);
		return true;
	});
	if (changed) invalidatePublicCache(db);
	return changed;
}

/** Every sponsor with its link host, status and counters (all-time totals and the last `days` days). */
export function listForAdmin(
	db: Db,
	now: number = Date.now(),
	days: number = STATS_DAYS
): AdminList {
	const rows = db
		.select()
		.from(sponsor)
		.orderBy(asc(sponsor.sortOrder), asc(sponsor.name), asc(sponsor.id))
		.all();
	const totals = new Map(
		db
			.select({
				id: sponsorStat.sponsorId,
				clicks: sql<number>`sum(${sponsorStat.clicks})`,
				impressions: sql<number>`sum(${sponsorStat.impressions})`
			})
			.from(sponsorStat)
			.groupBy(sponsorStat.sponsorId)
			.all()
			.map((t) => [t.id, t])
	);
	const since = utcDay(now - (days - 1) * DAY_MS);
	const daily = new Map<string, SponsorDay[]>();
	for (const stat of db
		.select()
		.from(sponsorStat)
		.where(gte(sponsorStat.day, since))
		.orderBy(asc(sponsorStat.day))
		.all()) {
		const list = daily.get(stat.sponsorId) ?? [];
		list.push({ day: stat.day, clicks: stat.clicks, impressions: stat.impressions });
		daily.set(stat.sponsorId, list);
	}
	const sums = new Map<Currency, MoneyTotal>();
	for (const row of rows) {
		if (row.amount === null) continue;
		const currency = row.currency as Currency;
		const sum = sums.get(currency) ?? { currency, active: 0, all: 0 };
		sum.all += row.amount;
		if (row.active) sum.active += row.amount;
		sums.set(currency, sum);
	}
	const sponsors = rows.map((row) => {
		const link = checkLinkUrl(row.linkUrl);
		const total = totals.get(row.id);
		return {
			id: row.id,
			name: row.name,
			tier: row.tier as SponsorTier,
			blurbVi: row.blurbVi,
			blurbEn: row.blurbEn,
			logo: toLogo(row),
			linkUrl: row.linkUrl,
			amount: row.amount,
			currency: row.currency as Currency,
			showAmount: row.showAmount,
			displayHost: link.ok ? link.displayHost : new URL(row.linkUrl).hostname,
			idn: link.ok && link.idn,
			startsAt: row.startsAt,
			endsAt: row.endsAt,
			active: row.active,
			sortOrder: row.sortOrder,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			status: statusOf(row, now),
			totals: { clicks: total?.clicks ?? 0, impressions: total?.impressions ?? 0 },
			daily: daily.get(row.id) ?? []
		};
	});
	return {
		sponsors,
		moneyTotals: [...sums.values()]
	};
}

/**
 * The sponsors to show: active and inside their window, grouped by tier (title, gold, silver,
 * bronze), by sort order then name. Cached for a minute per database; a mutation drops it.
 */
export function listPublic(db: Db, now: number = Date.now()): PublicSponsors {
	const hit = cache.get(db);
	if (hit && now >= hit.at && now - hit.at < PUBLIC_CACHE_MS) return hit.value;
	const value = Object.fromEntries(
		SPONSOR_TIERS.map((tier) => [tier, []])
	) as unknown as PublicSponsors;
	const rows = db
		.select()
		.from(sponsor)
		.where(withinWindow(now))
		.orderBy(asc(sponsor.sortOrder), asc(sponsor.name), asc(sponsor.id))
		.all();
	for (const row of rows) {
		const logo = toLogo(row);
		const shown = row.showAmount && row.amount !== null;
		value[row.tier as SponsorTier].push({
			id: row.id,
			name: row.name,
			tier: row.tier as SponsorTier,
			blurbVi: row.blurbVi,
			blurbEn: row.blurbEn,
			logoUrl: logo ? `/media/sponsors/${logo.hash}.${logo.ext}` : null,
			href: `/r/${row.id}`,
			...(shown ? { amount: row.amount!, currency: row.currency as Currency } : {})
		});
	}
	cache.set(db, { at: now, value });
	return value;
}

/** Ids shown right now (what an impression may be counted for). */
export const publicSponsorIds = (db: Db, now: number): Set<string> =>
	new Set(Object.values(listPublic(db, now)).flatMap((list) => list.map((s) => s.id)));

/** The stored link of a sponsor that is shown right now, else null (unknown, inactive, outside its window). */
export function redirectTarget(
	db: Db,
	id: string,
	now: number
): { id: string; url: string } | null {
	const row = db
		.select({ id: sponsor.id, url: sponsor.linkUrl })
		.from(sponsor)
		.where(and(eq(sponsor.id, id), withinWindow(now)))
		.get();
	return row ?? null;
}
