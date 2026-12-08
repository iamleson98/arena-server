import { db } from '#lib/server/db/index.js';
import { publicPaths, sitemapXml } from '#lib/server/site/sitemap.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ url }) =>
	new Response(sitemapXml(url.origin, publicPaths(db())), {
		headers: {
			'content-type': 'application/xml; charset=utf-8',
			'cache-control': 'public, s-maxage=3600'
		}
	});
