import { json } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => {
	try {
		db().$client.prepare('SELECT 1').get();
		return json({ status: 'ok', now: Date.now() });
	} catch {
		return json({ status: 'error', db: 'unavailable' }, { status: 503 });
	}
};
