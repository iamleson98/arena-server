import { lte } from 'drizzle-orm';
import { openDatabase } from '../../src/lib/server/db/connection.ts';
import { oauthState } from '../../src/lib/server/db/schema.ts';
import { gcMedia } from '../../src/lib/server/sponsors/media.ts';
import { databasePath, log } from './common.ts';

/**
 * Daily housekeeping (`chess-arena-gc.timer`): sponsor logos no sponsor row references and older
 * than 24 hours (`gcMedia`, the function the sponsor service documents), and expired `oauth_state`
 * rows (sign-in start only purges a bounded batch). Safe to run twice and while the service runs.
 */
async function main(): Promise<number> {
	const database = openDatabase(databasePath());
	try {
		const media = await gcMedia(database);
		const states = database
			.delete(oauthState)
			.where(lte(oauthState.expiresAt, Date.now()))
			.run();
		log('gc.done', {
			mediaDeleted: media.deleted,
			mediaKept: media.kept,
			oauthStatesDeleted: states.changes
		});
		return 0;
	} finally {
		database.$client.close();
	}
}

process.exitCode = await main();
