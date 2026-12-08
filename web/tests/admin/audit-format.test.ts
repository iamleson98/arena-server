import { describe, expect, it } from 'vitest';
import {
	auditQuery,
	describePayload,
	readAuditFilters
} from '../../src/lib/features/admin/audit/format.ts';
import { counters, jobState, tokenState } from '../../src/lib/features/admin/dashboard/model.ts';
import { ADMIN_NAV, activeNavPath } from '../../src/lib/features/admin/shell/nav.ts';

describe('describePayload', () => {
	it('prints a sponsor diff as plain lines', () => {
		const text = describePayload({
			changes: { name: { from: 'A', to: 'B' }, amount: { from: null, to: 500 } }
		});
		expect(text).toBe('name: "A" -> "B"\namount: null -> 500');
	});

	it('prints anything else as indented JSON', () => {
		expect(describePayload({ reason: 'x', n: 1 })).toBe('{\n  "reason": "x",\n  "n": 1\n}');
		expect(describePayload({})).toBe('{}');
		expect(describePayload({ changes: 'odd' })).toContain('"changes": "odd"');
	});

	it('keeps the rest of the payload after a diff', () => {
		const text = describePayload({ changes: { a: { from: 1, to: 2 } }, reason: 'because' });
		expect(text.startsWith('a: 1 -> 2\n')).toBe(true);
		expect(text).toContain('"reason": "because"');
	});
});

describe('the audit query', () => {
	it('tolerates anything typed', () => {
		expect(readAuditFilters(new URLSearchParams(''))).toEqual({
			page: 1,
			actor: undefined,
			action: undefined
		});
		expect(readAuditFilters(new URLSearchParams('page=-4&actor=%20&action=x'))).toEqual({
			page: 1,
			actor: undefined,
			action: 'x'
		});
		expect(readAuditFilters(new URLSearchParams('page=abc')).page).toBe(1);
		expect(readAuditFilters(new URLSearchParams('page=3&actor=boss')).page).toBe(3);
		expect(readAuditFilters(new URLSearchParams('page=99999999999')).page).toBe(100_000);
		expect(
			readAuditFilters(new URLSearchParams(`actor=${'a'.repeat(200)}`)).actor
		).toHaveLength(64);
	});

	it('writes the filters back for the pager', () => {
		expect(auditQuery({ page: 2, actor: 'boss', action: 'sponsor.create' }, 3)).toBe(
			'page=3&actor=boss&action=sponsor.create'
		);
		expect(auditQuery({ page: 1 }, 1)).toBe('');
	});
});

describe('dashboard view models', () => {
	it('words a job state', () => {
		const job = { enabled: true, stale: false, lastRunStatus: 'ok', lastSuccessAt: 1 };
		expect(jobState(job).label).toBe('admin.sync.state.ok');
		expect(jobState({ ...job, stale: true }).tone).toBe('bad');
		expect(jobState({ ...job, lastRunStatus: 'failed' }).label).toBe(
			'admin.sync.state.failing'
		);
		expect(jobState({ ...job, enabled: false, stale: true }).label).toBe(
			'admin.sync.state.off'
		);
	});

	it('words the organizer token', () => {
		expect(tokenState('valid').tone).toBe('ok');
		expect(tokenState('absent').tone).toBe('bad');
		expect(tokenState('expired').tone).toBe('bad');
		expect(tokenState('unknown').tone).toBe('warn');
		expect(tokenState('whatever').label).toBe('admin.sync.token.unknown');
	});

	it('flags the counters that wait on someone', () => {
		const tiles = counters({
			pendingApprovals: 2,
			openAppeals: 0,
			openFlagReports: 1,
			pendingOutbox: 5,
			failedOutbox: 0
		});
		expect(tiles.filter((tile) => tile.attention).map((tile) => tile.key)).toEqual([
			'approvals',
			'flags'
		]);
		expect(tiles.find((tile) => tile.key === 'outbox')?.attention).toBe(false);
	});
});

describe('the rail', () => {
	it('lists every admin area once, each under /admin', () => {
		const paths = ADMIN_NAV.flatMap((group) => group.items.map((item) => item.path));
		expect(new Set(paths).size).toBe(paths.length);
		for (const area of [
			'seasons',
			'participants',
			'tournaments',
			'appeals',
			'flags',
			'review',
			'sponsors',
			'rules',
			'announcements',
			'sync',
			'audit',
			'settings'
		])
			expect(paths, area).toContain(`/admin/${area}`);
		expect(paths).toContain('/admin');
	});

	it('marks the longest matching entry as current', () => {
		expect(activeNavPath('/admin')).toBe('/admin');
		expect(activeNavPath('/admin/sponsors')).toBe('/admin/sponsors');
		expect(activeNavPath('/admin/sponsors/abc')).toBe('/admin/sponsors');
		expect(activeNavPath('/admin/seasons/s1/finalists')).toBe('/admin/seasons');
		expect(activeNavPath('/admin/verify')).toBeNull();
	});
});
