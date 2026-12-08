import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	announcement,
	flagReport,
	sponsor,
	tournamentGame,
	trophy
} from '../../src/lib/server/db/schema.ts';
import {
	adminAudit,
	adminDashboard,
	adminFinalistReport,
	adminFlagReports,
	adminParticipants,
	adminSyncDashboard,
	adminTournaments,
	getChampions,
	getHome,
	getPlayer,
	getRules,
	getSeasonBanner,
	getStandings,
	getTournament,
	getTournamentList,
	verifyAuditChunk
} from '../../src/lib/server/portal/index.ts';
import { audit } from '../../src/lib/server/standings/audit.ts';
import { recomputeSeason, refreshLive } from '../../src/lib/server/standings/recompute.ts';
import {
	DAY,
	SEASON_ID,
	T0,
	addFinalSnapshot,
	addResults,
	addTournament,
	seedSeason,
	shuffled,
	tempDb,
	type TestDb
} from '../standings/world.ts';

// Every read model on a season of 600 players and 16 tournaments (9 600 result rows, 4 800 games,
// 5 000 audit rows). Runs alone through `bun run test:perf`: parallel suites make timing flaky.
// The budget is the median of five calls after a warm-up; typical figures are printed.
const BUDGET_MS = 20;
const PLAYERS = 600;
const TOURNAMENTS = 16;
const NOW = T0 + 81 * DAY;

let t: TestDb;
let users: string[];

beforeAll(() => {
	t = tempDb();
	users = seedSeason(t.db, { users: PLAYERS, config: { fieldScaleK: 30, minField: 8 } });
	t.db.transaction((tx) => {
		users.forEach((id, i) =>
			t.db.$client
				.prepare('UPDATE season_participant SET band = ? WHERE user_id = ?')
				.run(['U1200', '1200-1599', '1600-1999', '2000+'][i % 4], id)
		);
		for (let i = 0; i < TOURNAMENTS; i++) {
			const id = `t${i + 1}`;
			const startsAt = T0 + (7 + i * 5) * DAY;
			addTournament(tx, id, { startsAt });
			const order = shuffled(users, i + 3);
			addResults(tx, id, order);
			addFinalSnapshot(tx, id, startsAt + 3 * 3_600_000);
			for (let g = 0; g < 300; g++) {
				tx.insert(tournamentGame)
					.values({
						id: `${id}-g${g}`,
						tournamentId: id,
						whiteId: order[g * 2]!,
						blackId: order[g * 2 + 1]!,
						result: g % 3 === 0 ? 'draw' : g % 2 ? 'white' : 'black',
						clocks: Array.from({ length: 60 }, (_, k) => 18000 - k * 120),
						accuracy: { [order[g * 2]!]: 80 },
						fetchedAt: startsAt
					})
					.run();
			}
		}
		addTournament(tx, 'running', { startsAt: T0 + 80 * DAY, status: 'started' });
		addResults(tx, 'running', shuffled(users, 99), { final: false, fetchedAt: NOW - 1000 });
		for (let i = 0; i < 10; i++) {
			tx.insert(sponsor)
				.values({
					id: `sp${i}`,
					name: `Sponsor ${i}`,
					tier: (['title', 'gold', 'silver', 'bronze'] as const)[i % 4]!,
					linkUrl: 'https://example.com',
					createdAt: T0
				})
				.run();
		}
		tx.insert(announcement)
			.values({
				id: 'a',
				textVi: 'a',
				textEn: 'a',
				startsAt: T0,
				authorId: 'x',
				createdAt: T0
			})
			.run();
		tx.insert(trophy)
			.values({ id: 'tr', seasonId: SEASON_ID, userId: users[0]!, rank: 1, awardedAt: T0 })
			.run();
		for (let i = 0; i < 40; i++) {
			tx.insert(flagReport)
				.values({
					id: `f${i}`,
					seasonId: SEASON_ID,
					userId: users[i]!,
					note: 'n',
					createdBy: 'sync',
					createdAt: T0 + i
				})
				.run();
		}
		for (let i = 0; i < 5000; i++) {
			audit(tx, { at: T0 + i, actor: 'admin', action: `a.${i % 20}`, payload: { i } });
		}
	});
	recomputeSeason(t.db, SEASON_ID, NOW - DAY);
	refreshLive(t.db, SEASON_ID, NOW);
});
afterAll(() => t.close());

function median(label: string, work: () => unknown): number {
	work();
	const times = Array.from({ length: 5 }, () => {
		const started = performance.now();
		work();
		return performance.now() - started;
	}).sort((a, b) => a - b);
	console.log(`portal perf: ${label} ${times[2]!.toFixed(2)} ms`);
	return times[2]!;
}

describe('portal read models on 600 players x 16 tournaments', () => {
	const models: [string, () => unknown][] = [
		['getSeasonBanner', () => getSeasonBanner(t.db, NOW)],
		['getHome', () => getHome(t.db, NOW)],
		['getStandings page of 50', () => getStandings(t.db, { pageSize: 50 }, NOW)],
		['getStandings band + search', () => getStandings(t.db, { band: '2000+', q: 'u1' }, NOW)],
		['getTournamentList finished', () => getTournamentList(t.db, { status: 'finished' }, NOW)],
		[
			'getTournament 100 of 600 results',
			() => getTournament(t.db, 't7', { pageSize: 100 }, NOW)
		],
		['getPlayer', () => getPlayer(t.db, 'u01', NOW)],
		['getRules', () => getRules(t.db, undefined, NOW)],
		['getChampions', () => getChampions(t.db, NOW)],
		['adminDashboard', () => adminDashboard(t.db, NOW)],
		[
			'adminParticipants page of 50',
			() => adminParticipants(t.db, { seasonId: SEASON_ID }, NOW)
		],
		['adminTournaments', () => adminTournaments(t.db, SEASON_ID, NOW)],
		['adminAudit page of 50', () => adminAudit(t.db, { actor: 'admin', page: 40 }, NOW)],
		['verifyAuditChunk 500 rows', () => verifyAuditChunk(t.db)],
		['adminFlagReports', () => adminFlagReports(t.db, { status: 'open' }, NOW)],
		['adminSyncDashboard', () => adminSyncDashboard(t.db, NOW)],
		['adminFinalistReport', () => adminFinalistReport(t.db, SEASON_ID, NOW)]
	];

	it.each(models)('%s stays under the budget', (label, work) => {
		expect(median(label, work)).toBeLessThan(BUDGET_MS);
	});
});
