import { describe, expect, it } from 'vitest';
import {
	clockLabel,
	formatMoney,
	formatPoints,
	hueOf,
	initials
} from '../../src/lib/features/format.ts';
import { meFromResponse, participationOf } from '../../src/lib/features/me.ts';
import { alternates, canonicalUrl, jsonLdText, breadcrumbs } from '../../src/lib/features/seo.ts';
import { publicPaths, robotsTxt, sitemapXml } from '../../src/lib/server/site/sitemap.ts';
import { tempDb } from '../standings/world.ts';

describe('formatting', () => {
	it('trims points to two decimals in both languages', () => {
		expect(formatPoints(121.5, 'en')).toBe('121.5');
		expect(formatPoints(93.2501, 'en')).toBe('93.25');
		expect(formatPoints(93.25, 'vi')).toBe('93,25');
	});

	it('turns seconds clocks into minutes', () => {
		expect(clockLabel('180+2')).toBe('3+2');
		expect(clockLabel('30+0')).toBe('0.5+0');
		expect(clockLabel('weird')).toBe('weird');
	});

	it('formats money in the smallest unit of its currency', () => {
		expect(formatMoney(1_500_000, 'VND', 'en')).toContain('1,500,000');
		expect(formatMoney(150_000, 'USD', 'en')).toContain('1,500.00');
	});

	it('gives every player a stable disc', () => {
		expect(initials('nguyen minh')).toBe('NM');
		expect(initials('baoan')).toBe('BA');
		expect(hueOf('abc')).toBe(hueOf('abc'));
		expect(hueOf('abc')).toBeLessThan(360);
	});

	it('reads the participation status of whatever the endpoint answers', () => {
		expect(participationOf({ status: 'active' })).toBe('active');
		expect(participationOf({ participation: { status: 'pending' } })).toBe('pending');
		expect(participationOf({ joined: true })).toBe('active');
		expect(participationOf(null)).toBe('none');
		expect(participationOf({ status: 'removed' })).toBe('none');
	});
});

describe('seo', () => {
	it('builds canonical and alternate addresses per language', () => {
		expect(canonicalUrl('https://x.test', '/standings', 'en')).toBe(
			'https://x.test/en/standings'
		);
		expect(canonicalUrl('https://x.test', '/', 'vi')).toBe('https://x.test/');
		expect(alternates('https://x.test', '/standings').map((a) => a.hreflang)).toEqual([
			'vi',
			'en',
			'x-default'
		]);
	});

	it('escapes JSON-LD so it can never end its element', () => {
		const text = jsonLdText({ name: '</script><b>&' });
		expect(text).not.toMatch(/[<>&]/);
		expect(JSON.parse(text).name).toBe('</script><b>&');
	});

	it('lists crumbs with positions', () => {
		const crumbs = breadcrumbs('https://x.test', 'vi', [{ name: 'A', path: '/' }]);
		expect(crumbs.itemListElement[0]).toMatchObject({ position: 1, item: 'https://x.test/' });
	});
});

describe('sitemap and robots', () => {
	it('lists the fixed pages in both languages and hides private areas from robots', () => {
		const t = tempDb();
		try {
			const paths = publicPaths(t.db);
			expect(paths).toContain('/standings');
			expect(paths).toContain('/leaderboard/blitz');
			expect(paths.some((p) => p.startsWith('/tournaments'))).toBe(false);
			const xml = sitemapXml('https://x.test', ['/standings']);
			expect(xml).toContain('<loc>https://x.test/standings</loc>');
			expect(xml).toContain('<loc>https://x.test/en/standings</loc>');
			expect(xml).toContain('hreflang="vi"');
		} finally {
			t.close();
		}
		const robots = robotsTxt('https://x.test');
		expect(robots).toContain('Disallow: /admin');
		expect(robots).toContain('Sitemap: https://x.test/sitemap.xml');
	});
});

describe('own standing', () => {
	it('reads rank and points from the participation view and nothing else', async () => {
		const { standingOf } = await import('../../src/lib/features/me.ts');
		expect(
			standingOf({
				player: {
					season: { rank: 17, points: 14.08, pointsNum: 422, countedCount: 8, band: 'x' }
				}
			})
		).toEqual({ rank: 17, points: 14.08, pointsNum: 422, countedCount: 8, band: 'x' });
		expect(standingOf({ player: { season: null } })).toBeNull();
		expect(standingOf({ player: null })).toBeNull();
		expect(standingOf(null)).toBeNull();
	});
});

describe('meFromResponse', () => {
	const user = { displayName: 'An', emailVerified: true };

	it('reads the user from a 200 and treats anything else as signed out', () => {
		expect(meFromResponse(200, { user })).toEqual(user);
		expect(meFromResponse(200, { user: null })).toBeNull();
		expect(meFromResponse(200, { user: { displayName: 1 } })).toBeNull();
		expect(meFromResponse(401, null)).toBeNull();
		expect(meFromResponse(503, null)).toBeNull();
		expect(meFromResponse(null, null)).toBeNull();
	});

	it('keeps the previous user on a 429 instead of signing them out', () => {
		expect(meFromResponse(429, null)).toBe('keep');
	});
});
