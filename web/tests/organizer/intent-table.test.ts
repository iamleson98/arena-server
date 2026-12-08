import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { organizerIntent, season } from '../../src/lib/server/db/schema.ts';
import { findIntentByMarker } from '../../src/lib/server/organizer/index.ts';
import { insertIntent, moveIntent } from '../../src/lib/server/organizer/store.ts';
import { organizerHarness, SEASON_ID, type OrganizerHarness } from './harness.ts';

let h: OrganizerHarness;
beforeEach(async () => {
	h = await organizerHarness();
});
afterEach(() => h.close());

const raw = (sql: string) => h.db.$client.prepare(sql).run();
const row = (id: string, kind = 'create_arena', dedupe = id, status = 'planned', marker = 'NULL') =>
	`INSERT INTO organizer_intent (id, kind, dedupe_key, payload, status, marker, created_at, updated_at, created_by)
	 VALUES ('${id}', '${kind}', '${dedupe}', '{}', '${status}', ${marker}, 1, 1, 'tester')`;

describe('organizer_intent (migration 0004)', () => {
	it('exists with the documented columns', () => {
		const columns = h.db.$client
			.prepare(`SELECT name FROM pragma_table_info('organizer_intent') ORDER BY cid`)
			.all()
			.map((c) => (c as { name: string }).name);
		expect(columns).toEqual([
			'id',
			'kind',
			'season_id',
			'dedupe_key',
			'payload',
			'marker',
			'status',
			'lichess_id',
			'attempts',
			'last_error',
			'created_at',
			'updated_at',
			'created_by'
		]);
	});

	it('is unique on (kind, dedupe_key) and on the marker', () => {
		raw(row('A', 'create_arena', 'k1', 'planned', `'[sa:M1]'`));
		expect(() => raw(row('B', 'create_arena', 'k1'))).toThrow(/UNIQUE/);
		raw(row('C', 'terminate', 'k1'));
		expect(() => raw(row('D', 'create_arena', 'k2', 'planned', `'[sa:M1]'`))).toThrow(/UNIQUE/);
	});

	it('only accepts the known kinds and statuses', () => {
		expect(() => raw(row('A', 'launch_rocket'))).toThrow(/CHECK/);
		expect(() => raw(row('B', 'create_swiss', 'b', 'done'))).toThrow(/CHECK/);
		for (const [i, kind] of [
			'create_arena',
			'create_swiss',
			'update_allowlist',
			'terminate',
			'accept_request',
			'decline_request',
			'kick_member'
		].entries()) {
			raw(row(`K${i}`, kind));
		}
	});

	it('references a season', () => {
		raw(row('A'));
		expect(() => raw(`UPDATE organizer_intent SET season_id = 'nope' WHERE id = 'A'`)).toThrow(
			/FOREIGN KEY/
		);
		raw(`UPDATE organizer_intent SET season_id = '${SEASON_ID}' WHERE id = 'A'`);
		expect(h.db.select().from(season).all()).toHaveLength(1);
	});

	it('findIntentByMarker matches an intent by marker only', () => {
		raw(row('A', 'create_arena', 'k', 'planned', `'[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AB]'`));
		expect(findIntentByMarker(h.db, '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AB]')?.id).toBe('A');
		expect(findIntentByMarker(h.db, '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AC]')).toBeUndefined();
	});

	it('insertIntent returns the existing row for a duplicate key; moveIntent is compare-and-set', () => {
		const base = {
			kind: 'terminate',
			seasonId: null,
			dedupeKey: 'x',
			payload: {},
			createdBy: 't'
		} as const;
		const first = insertIntent(h.db, { ...base, id: 'I1' }, 10);
		const second = insertIntent(h.db, { ...base, id: 'I2' }, 11);
		expect(first.created).toBe(true);
		expect(second).toMatchObject({ created: false, row: { id: 'I1' } });
		expect(moveIntent(h.db, first.row, { status: 'sent', attempts: 1 }, 12)).toBe(true);
		expect(moveIntent(h.db, first.row, { status: 'sent', attempts: 1 }, 13)).toBe(false);
		expect(h.db.select().from(organizerIntent).get()).toMatchObject({
			status: 'sent',
			attempts: 1,
			updatedAt: 12
		});
	});
});
