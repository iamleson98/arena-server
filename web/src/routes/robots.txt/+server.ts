import { robotsTxt } from '#lib/server/site/sitemap.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ url }) =>
	new Response(robotsTxt(url.origin), {
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'public, s-maxage=3600'
		}
	});
