import { json } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import { loopDelay } from '#lib/server/http/loop-delay.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => {
	try {
		db().$client.prepare('SELECT 1').get();
		const loop = loopDelay();
		return json({
			status: 'ok',
			now: Date.now(),
			eventLoopDelayP99Ms: loop.p99Ms,
			eventLoopDelayMaxMs: loop.maxMs
		});
	} catch {
		return json({ status: 'error', db: 'unavailable' }, { status: 503 });
	}
};
