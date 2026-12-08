import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import { sponsorStat } from '../../src/lib/server/db/schema.ts';
import {
	beaconResponse,
	clickResponse,
	mediaResponse,
	publicSponsorsResponse
} from '../../src/lib/server/sponsors/http.ts';
import { storeLogo } from '../../src/lib/server/sponsors/media.ts';
import { createSponsor, setActive, updateSponsor } from '../../src/lib/server/sponsors/service.ts';
import { SponsorStats, flushSponsorStats } from '../../src/lib/server/sponsors/stats.ts';
import { tempDb, type TestDb } from '../standings/world.ts';
import { png } from './images.ts';

const ORIGIN = 'https://chess.example.org';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 5, 1, 12);
const IP = '198.51.100.23';
let t: TestDb;
let stats: SponsorStats;
let live: string;
let dir: string;
beforeEach(() => {
	t = tempDb();
	stats = new SponsorStats();
	dir = mkdtempSync(path.join(tmpdir(), 'sponsor-http-'));
	live = createSponsor(
		t.db,
		'admin',
		{ name: 'Live', tier: 'gold', linkUrl: 'https://live.example.com/landing?ref=arena' },
		T0
	).id;
});
afterEach(() => {
	t.close();
	rmSync(dir, { recursive: true, force: true });
});

const rows = () => t.db.select().from(sponsorStat).all();
/** What a browser sends when a person follows the link on one of our pages. */
const NAVIGATION = {
	'sec-fetch-mode': 'navigate',
	'sec-fetch-dest': 'document',
	'sec-fetch-site': 'same-origin'
};
const click = (
	id: string,
	init: RequestInit & { headers?: Record<string, string> } = {},
	address: string | null = IP,
	now = T0
) =>
	clickResponse(t.db, stats, {
		id,
		request: new Request(`${ORIGIN}/r/${id}`, {
			...init,
			headers: { ...NAVIGATION, ...init.headers }
		}),
		address,
		now
	});
const beacon = (
	body: unknown,
	address: string | null = IP,
	headers: Record<string, string> = {}
) => {
	const text = typeof body === 'string' ? body : JSON.stringify(body);
	return beaconResponse(t.db, stats, {
		request: new Request(`${ORIGIN}/api/i`, {
			method: 'POST',
			headers: {
				'content-type': 'text/plain',
				'content-length': String(text.length),
				...headers
			},
			body: text
		}),
		address,
		now: T0
	});
};
const flush = () => flushSponsorStats(t.db, stats);

describe('GET /r/{id}', () => {
	it('302s to the stored link only, with no-store and no-referrer', () => {
		const response = click(live);
		expect(response.status).toBe(302);
		expect(response.headers.get('location')).toBe('https://live.example.com/landing?ref=arena');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('referrer-policy')).toBe('no-referrer');
	});

	it('never follows a target parameter', () => {
		const response = clickResponse(t.db, stats, {
			id: live,
			request: new Request(
				`${ORIGIN}/r/${live}?target=https://evil.example&url=//evil.example`
			),
			address: IP,
			now: T0
		});
		expect(response.headers.get('location')).toBe('https://live.example.com/landing?ref=arena');
	});

	it('404s for unknown, malformed, inactive, expired and not yet started sponsors', () => {
		const off = createSponsor(
			t.db,
			'a',
			{ name: 'Off', tier: 'gold', linkUrl: 'https://o.example.com', active: false },
			T0
		).id;
		const old = createSponsor(
			t.db,
			'a',
			{ name: 'Old', tier: 'gold', linkUrl: 'https://o.example.com', endsAt: T0 - 1 },
			T0
		).id;
		const future = createSponsor(
			t.db,
			'a',
			{ name: 'Fut', tier: 'gold', linkUrl: 'https://o.example.com', startsAt: T0 + DAY },
			T0
		).id;
		for (const id of [
			off,
			old,
			future,
			'01ARZ3NDEKTSV4RRFFQ69G5FAV',
			'nope',
			'../x',
			live.toLowerCase(),
			'',
			`${live}x`
		]) {
			const response = click(id);
			expect(response.status).toBe(404);
			expect(response.headers.has('location')).toBe(false);
		}
		flush();
		expect(rows()).toEqual([]);
	});

	it('counts a click once per visitor per day, not for another visitor twice', () => {
		click(live);
		click(live);
		click(live, {}, '198.51.100.24');
		click(live, {}, '198.51.100.24', T0 + 5000);
		flush();
		expect(rows()).toEqual([{ sponsorId: live, day: '2026-06-01', clicks: 2, impressions: 0 }]);
	});

	it('counts only a person following the link: a navigation to a document from our page or typed', () => {
		const redirects = (headers: Record<string, string>) => {
			const response = clickResponse(t.db, stats, {
				id: live,
				request: new Request(`${ORIGIN}/r/${live}`, { headers }),
				address: IP,
				now: T0
			});
			expect(response.status).toBe(302);
		};
		redirects({}); // a script or a crawler sends none of the Sec-Fetch headers
		redirects({ ...NAVIGATION, 'sec-fetch-mode': 'no-cors' }); // an <img> or a fetch
		redirects({ ...NAVIGATION, 'sec-fetch-dest': 'image' });
		redirects({ ...NAVIGATION, 'sec-fetch-site': 'cross-site' }); // from another site
		redirects({ ...NAVIGATION, 'sec-fetch-site': 'same-site' });
		flush();
		expect(rows()).toEqual([]);
		// a typed or bookmarked address says `none`, and counts
		click(live, { headers: { 'sec-fetch-site': 'none' } });
		flush();
		expect(rows().map((r) => r.clicks)).toEqual([1]);
	});

	it('counts again the next UTC day', () => {
		click(live);
		click(live, {}, IP, T0 + DAY);
		flush();
		expect(
			rows()
				.map((r) => [r.day, r.clicks])
				.sort()
		).toEqual([
			['2026-06-01', 1],
			['2026-06-02', 1]
		]);
	});

	it.each([
		['Sec-Purpose', 'prefetch'],
		['Sec-Purpose', 'prefetch;anonymous-client-ip'],
		['Purpose', 'prefetch'],
		['Purpose', 'Prefetch']
	])('redirects but does not count a prefetch (%s: %s)', (name, value) => {
		expect(click(live, { headers: { [name]: value } }).status).toBe(302);
		flush();
		expect(rows()).toEqual([]);
		click(live);
		flush();
		expect(rows()[0].clicks).toBe(1);
	});

	it('does not count a HEAD request, and redirects without counting when the address is unknown', () => {
		expect(click(live, { method: 'HEAD' }).status).toBe(302);
		expect(click(live, {}, null).status).toBe(302);
		expect(click(live, {}, 'garbage').status).toBe(302);
		flush();
		expect(rows()).toEqual([]);
	});
});

describe('POST /api/i', () => {
	it('answers an empty no-store 204 and counts one impression per visitor per sponsor per day', async () => {
		const other = createSponsor(
			t.db,
			'a',
			{ name: 'Other', tier: 'silver', linkUrl: 'https://o.example.com' },
			T0
		).id;
		const response = await beacon({ ids: [live, other, live] });
		expect(response.status).toBe(204);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.text()).toBe('');
		await beacon({ ids: [live, other] });
		await beacon({ ids: [live] }, '198.51.100.99');
		flush();
		expect(
			rows()
				.map((r) => [r.sponsorId === live ? 'live' : 'other', r.impressions])
				.sort()
		).toEqual([
			['live', 2],
			['other', 1]
		]);
		expect(rows().every((r) => r.clicks === 0)).toBe(true);
	});

	it('ignores unknown, inactive and malformed ids', async () => {
		const off = createSponsor(
			t.db,
			'a',
			{ name: 'Off', tier: 'gold', linkUrl: 'https://o.example.com' },
			T0
		).id;
		setActive(t.db, 'a', off, false, T0);
		await beacon({ ids: [off, '01ARZ3NDEKTSV4RRFFQ69G5FAV', '../x', live] });
		flush();
		expect(rows().map((r) => r.sponsorId)).toEqual([live]);
	});

	it('ignores a body with more than 8 ids, a bad shape, bad JSON or a body over the limit, still with a 204', async () => {
		const ids = Array.from({ length: 9 }, (_, i) => (i === 0 ? live : `x${i}`));
		const bodies: unknown[] = [
			{ ids },
			{ ids: 'x' },
			{ ids: [1] },
			{ nope: [live] },
			[live],
			'{not json',
			'',
			{ ids: [live], pad: 'x'.repeat(5000) }
		];
		for (const body of bodies) expect((await beacon(body)).status).toBe(204);
		const oversize = await beacon({ ids: [live] }, IP, { 'content-length': '999999' });
		expect(oversize.status).toBe(204);
		const noLength = beaconResponse(t.db, stats, {
			request: new Request(`${ORIGIN}/api/i`, { method: 'POST', body: 'x'.repeat(5000) }),
			address: IP,
			now: T0
		});
		expect((await noLength).status).toBe(204);
		flush();
		expect(rows()).toEqual([]);
	});

	it('accepts exactly 8 ids', async () => {
		const ids = [live];
		for (let i = 1; i < 8; i++)
			ids.push(
				createSponsor(
					t.db,
					'a',
					{ name: `Extra ${i}`, tier: 'bronze', linkUrl: 'https://e.example.com' },
					T0
				).id
			);
		await beacon({ ids });
		flush();
		expect(rows()).toHaveLength(8);
	});

	it('counts nothing without a usable address', async () => {
		expect((await beacon({ ids: [live] }, null)).status).toBe(204);
		flush();
		expect(rows()).toEqual([]);
	});
});

describe('GET /api/sponsors', () => {
	it('serves the public list with a shared-cache header and no personal data', async () => {
		updateSponsor(t.db, 'a', live, { blurbEn: 'Hello' }, T0);
		const response = publicSponsorsResponse(t.db, T0);
		expect(response.headers.get('cache-control')).toBe(
			'public, s-maxage=60, stale-while-revalidate=120'
		);
		expect(response.headers.get('content-type')).toContain('application/json');
		const body = (await response.json()) as Record<string, Array<Record<string, unknown>>>;
		expect(Object.keys(body)).toEqual(['title', 'gold', 'silver', 'bronze']);
		expect(body.gold).toHaveLength(1);
		expect(body.gold[0]).toMatchObject({ id: live, name: 'Live', href: `/r/${live}` });
		expect(JSON.stringify(body)).not.toContain('live.example.com');
		expect(response.headers.has('set-cookie')).toBe(false);
	});

	it('never returns an inactive or expired sponsor', async () => {
		createSponsor(
			t.db,
			'a',
			{ name: 'Off', tier: 'gold', linkUrl: 'https://o.example.com', active: false },
			T0
		);
		createSponsor(
			t.db,
			'a',
			{ name: 'Old', tier: 'gold', linkUrl: 'https://o.example.com', endsAt: T0 - 1 },
			T0
		);
		const body = (await publicSponsorsResponse(t.db, T0).json()) as Record<string, unknown[]>;
		expect(Object.values(body).flat()).toHaveLength(1);
	});

	it('never carries a private amount', async () => {
		updateSponsor(t.db, 'a', live, { amount: 424_242_424, showAmount: false }, T0 + 1);
		const text = await publicSponsorsResponse(t.db, T0 + 2).text();
		expect(text).not.toContain('424242424');
		expect(text).not.toContain('amount');
	});
});

describe('GET /media/sponsors/{file}', () => {
	it('streams a stored logo with the fixed type, nosniff, a deny-all CSP and an immutable cache', async () => {
		const stored = await storeLogo(await png(600, 300), dir);
		const response = await mediaResponse(dir, `${stored.hash}.${stored.ext}`);
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe(`image/${stored.ext}`);
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
		expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
		expect(response.headers.get('content-security-policy')).toBe("default-src 'none'");
		expect(response.headers.has('set-cookie')).toBe(false);
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(String(bytes.length)).toBe(response.headers.get('content-length'));
		expect(bytes.subarray(0, 4).toString('latin1')).toMatch(/^(\x89PNG|RIFF)$/);
	});

	it.each([
		'../etc/passwd',
		'..%2f..%2fetc%2fpasswd',
		`${'a'.repeat(64)}.svg`,
		`${'a'.repeat(64)}.png/../x`,
		`${'a'.repeat(64)}.png.`,
		`${'A'.repeat(64)}.png`,
		`${'a'.repeat(63)}.png`,
		`${'a'.repeat(64)}`,
		`.${'a'.repeat(64)}.png`,
		'',
		'%00',
		`${'a'.repeat(64)}.png\n`
	])('404s for the name %j', async (file) => {
		expect((await mediaResponse(dir, file)).status).toBe(404);
	});

	it('404s for a well-formed name that is not stored', async () => {
		expect((await mediaResponse(dir, `${'a'.repeat(64)}.png`)).status).toBe(404);
	});
});

describe('through the request hook', () => {
	let previous: string | undefined;
	beforeEach(() => {
		previous = process.env.ORIGIN;
		process.env.ORIGIN = ORIGIN;
	});
	afterEach(() => {
		if (previous === undefined) delete process.env.ORIGIN;
		else process.env.ORIGIN = previous;
	});

	const run = (request: Request, resolveWith: () => Response | Promise<Response>) => {
		const event = {
			request,
			url: new URL(request.url),
			params: {},
			route: { id: '/x' },
			locals: {}
		} as unknown as RequestEvent;
		return handle({
			event,
			resolve: (() => Promise.resolve(resolveWith())) as Parameters<
				typeof handle
			>[0]['resolve']
		});
	};

	it('refuses a cross-origin or originless beacon before the route runs', async () => {
		const attempts: Array<Record<string, string>> = [
			{ 'content-type': 'application/json', origin: 'https://evil.example' },
			{ 'content-type': 'application/json' }
		];
		for (const headers of attempts) {
			let reached = false;
			const response = await run(
				new Request(`${ORIGIN}/api/i`, {
					method: 'POST',
					headers,
					body: JSON.stringify({ ids: [live] })
				}),
				() => {
					reached = true;
					return new Response(null, { status: 204 });
				}
			);
			expect(response.status).toBe(403);
			expect(reached).toBe(false);
		}
		expect(stats.pending()).toBe(0);
	});

	it('lets a same-origin beacon through as a no-store 204', async () => {
		const response = await run(
			new Request(`${ORIGIN}/api/i`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: ORIGIN },
				body: JSON.stringify({ ids: [live] })
			}),
			() => beacon({ ids: [live] })
		);
		expect(response.status).toBe(204);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(stats.pending()).toBe(1);
	});

	it('keeps no-referrer and no-store on the redirect, and no-store on its 404', async () => {
		const ok = await run(new Request(`${ORIGIN}/r/${live}`), () => click(live));
		expect(ok.status).toBe(302);
		expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
		expect(ok.headers.get('cache-control')).toBe('no-store');
		const missing = await run(new Request(`${ORIGIN}/r/nope`), () => click('nope'));
		expect(missing.status).toBe(404);
		expect(missing.headers.get('cache-control')).toBe('no-store');
	});

	it('keeps the sponsors JSON shared-cacheable and the logo immutable for an anonymous request', async () => {
		const json = await run(new Request(`${ORIGIN}/api/sponsors`), () =>
			publicSponsorsResponse(t.db, T0)
		);
		expect(json.headers.get('cache-control')).toBe(
			'public, s-maxage=60, stale-while-revalidate=120'
		);
		const stored = await storeLogo(await png(100, 50), dir);
		const media = await run(
			new Request(`${ORIGIN}/media/sponsors/${stored.hash}.${stored.ext}`),
			() => mediaResponse(dir, `${stored.hash}.${stored.ext}`)
		);
		expect(media.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
		expect(media.headers.get('x-content-type-options')).toBe('nosniff');
		expect(media.headers.get('content-security-policy')).toBe("default-src 'none'");
	});
});
