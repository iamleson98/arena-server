import { describe, expect, it } from 'vitest';
import {
	liveTabRows,
	parseStandingsQuery,
	rowFor,
	standingsSearch
} from '../../src/lib/features/standings/query.ts';
import {
	parseTournamentsQuery,
	tournamentsSearch
} from '../../src/lib/features/tournaments/query.ts';
import type { StandingsRow } from '../../src/lib/server/portal/types.ts';

const q = (text: string) => new URLSearchParams(text);

describe('standings query', () => {
	it('falls back to defaults on anything odd', () => {
		expect(parseStandingsQuery(q('tab=nope&page=-4&q=%20%20'))).toEqual({
			tab: 'overall',
			q: '',
			page: 1
		});
		expect(parseStandingsQuery(q('page=abc')).page).toBe(1);
	});

	it('knows the overall and live tabs only, and ignores a band', () => {
		expect(parseStandingsQuery(q('tab=live&band=2000%2B'))).toEqual({
			tab: 'live',
			q: '',
			page: 1
		});
		expect(parseStandingsQuery(q('tab=bands')).tab).toBe('overall');
	});

	it('clips the search and the page', () => {
		const parsed = parseStandingsQuery(q(`q=${'x'.repeat(100)}&page=999999`));
		expect(parsed.q).toHaveLength(40);
		expect(parsed.page).toBe(4000);
	});

	it('writes only what differs from the defaults', () => {
		expect(standingsSearch({ tab: 'overall', q: '', page: 1 })).toBe('');
		expect(standingsSearch({ tab: 'live', q: 'an', page: 3 })).toBe('?tab=live&q=an&page=3');
	});
});

const row = (name: string, rank: number, projected: number | null): StandingsRow => ({
	name,
	rank,
	pointsNum: 10,
	points: 1,
	countedCount: 1,
	firstPlaces: 0,
	podiums: 0,
	bestRanks: [],
	projection:
		projected === null
			? null
			: {
					rank: projected,
					pointsIfEndedNowNum: 20,
					pointsIfEndedNow: 2,
					provisionalDeltaNum: 10,
					provisional: true
				}
});

describe('live tab', () => {
	it('orders by projected rank, unprojected rows last, and pages locally', () => {
		const rows = [row('a', 1, 3), row('b', 2, 1), row('c', 3, null), row('d', 4, 2)];
		expect(liveTabRows(rows, 1, 3).map((r) => r.name)).toEqual(['b', 'd', 'a']);
		expect(liveTabRows(rows, 2, 3).map((r) => r.name)).toEqual(['c']);
	});

	it('shows projected points and the rank change on the live tab', () => {
		expect(rowFor(row('a', 4, 1), 'live', 10)).toEqual({
			rank: 1,
			points: 2,
			delta: 3,
			provisional: true
		});
		expect(rowFor(row('a', 4, 1), 'overall', 10).rank).toBe(4);
	});
});

describe('tournaments query', () => {
	it('uses the default tab when the address names none', () => {
		expect(parseTournamentsQuery(q(''), 'running').tab).toBe('running');
		expect(parseTournamentsQuery(q('tab=finished'), 'running').tab).toBe('finished');
		expect(parseTournamentsQuery(q('tab=weird'), 'upcoming').tab).toBe('upcoming');
	});

	it('accepts only known kinds and safe perf names', () => {
		const parsed = parseTournamentsQuery(q('perf=blitz&kind=swiss&page=2'));
		expect(parsed).toMatchObject({ perf: 'blitz', kind: 'swiss', page: 2 });
		const bad = parseTournamentsQuery(q("perf=blitz';--&kind=other"));
		expect(bad.perf).toBeNull();
		expect(bad.kind).toBeNull();
	});

	it('writes the tab only when it differs from the default', () => {
		expect(tournamentsSearch({ tab: 'running' }, 'running')).toBe('');
		expect(tournamentsSearch({ tab: 'upcoming', perf: 'blitz' }, 'running')).toBe(
			'?tab=upcoming&perf=blitz'
		);
	});
});
