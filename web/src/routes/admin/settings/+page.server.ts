import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import pkg from '../../../../package.json';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { accessGateSettings, isProductionLike } from '#lib/server/auth/access/settings.js';
import { stepUpMs } from '#lib/server/auth/stepup/config.js';
import { db } from '#lib/server/db/index.js';
import { mediaDir } from '#lib/server/sponsors/media.js';
import { getSyncHealth, readSyncConfig } from '#lib/server/sync/index.js';
import type { PageServerLoad } from './$types';

export const prerender = false;

export type GateView =
	| { mode: 'on'; serviceTokens: boolean }
	| { mode: 'off'; reason: 'explicit' | 'not-configured' }
	| { mode: 'off'; reason: 'temporary'; until: number }
	| { mode: 'invalid' };

const gateView = (): GateView => {
	try {
		const settings = accessGateSettings();
		if (settings.mode === 'on')
			return { mode: 'on', serviceTokens: settings.allowServiceTokens };
		return settings.reason === 'temporary'
			? { mode: 'off', reason: 'temporary', until: settings.until }
			: { mode: 'off', reason: settings.reason };
	} catch {
		return { mode: 'invalid' };
	}
};

const stepUpMinutesOrNull = (): number | null => {
	try {
		return stepUpMs() / 60_000;
	} catch {
		return null;
	}
};

/** Can the media directory be written? A directory that does not exist yet counts when its nearest parent can. */
async function mediaWritable(): Promise<boolean> {
	let dir = mediaDir();
	for (;;) {
		try {
			await access(dir, constants.W_OK);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
			const parent = path.dirname(dir);
			if (parent === dir) return false;
			dir = parent;
		}
	}
}

// Read only, and no secret in any field: only states, numbers and yes/no.
export const load: PageServerLoad = async (event) => {
	requireAdmin(event, { stepUp: false });
	const now = Date.now();
	const client = db().$client;
	const pages = client.pragma('page_count', { simple: true }) as number;
	const pageSize = client.pragma('page_size', { simple: true }) as number;
	const health = getSyncHealth({ db: db(), now });
	return {
		serverNow: now,
		environment: isProductionLike(process.env) ? 'production' : 'development',
		stepUpMinutes: stepUpMinutesOrNull(),
		gate: gateView(),
		organizerToken: health.organizerToken,
		syncEnabled: readSyncConfig().enabled,
		syncMessage: health.sync.message,
		mediaWritable: await mediaWritable(),
		dbBytes: pages * pageSize,
		version: pkg.version
	};
};
