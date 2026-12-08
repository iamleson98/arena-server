import type { Tone } from '#lib/features/admin/tone.js';
import type { TranslationKey } from '#lib/i18n/index.js';

export type JobView = {
	enabled: boolean;
	stale: boolean;
	lastRunStatus: string | null;
	lastSuccessAt: number | null;
};

/** The state word of a sync job: a job that is off is `off`, a late one `stale`. */
export function jobState(job: JobView): { tone: Tone; label: TranslationKey } {
	if (!job.enabled) return { tone: 'muted', label: 'admin.sync.state.off' };
	if (job.stale) return { tone: 'bad', label: 'admin.sync.state.stale' };
	if (job.lastRunStatus === 'failed' || job.lastRunStatus === 'error') {
		return { tone: 'warn', label: 'admin.sync.state.failing' };
	}
	return { tone: 'ok', label: 'admin.sync.state.ok' };
}

/** `valid` is fine; `absent`, `expired` and `unknown` need the owner. */
export function tokenState(status: string): { tone: Tone; label: TranslationKey } {
	switch (status) {
		case 'valid':
			return { tone: 'ok', label: 'admin.sync.token.valid' };
		case 'absent':
			return { tone: 'bad', label: 'admin.sync.token.absent' };
		case 'expired':
			return { tone: 'bad', label: 'admin.sync.token.expired' };
		default:
			return { tone: 'warn', label: 'admin.sync.token.unknown' };
	}
}

export type Counter = {
	key: 'approvals' | 'appeals' | 'flags' | 'outbox' | 'failedOutbox';
	label: TranslationKey;
	value: number;
	href: string;
	/** Worth the owner's attention right now. */
	attention: boolean;
};

export type DashboardCounts = {
	pendingApprovals: number;
	openAppeals: number;
	openFlagReports: number;
	pendingOutbox: number;
	failedOutbox: number;
};

export function counters(counts: DashboardCounts): Counter[] {
	return [
		{
			key: 'approvals',
			label: 'admin.dash.counter.approvals',
			value: counts.pendingApprovals,
			href: '/admin/participants',
			attention: counts.pendingApprovals > 0
		},
		{
			key: 'appeals',
			label: 'admin.dash.counter.appeals',
			value: counts.openAppeals,
			href: '/admin/appeals',
			attention: counts.openAppeals > 0
		},
		{
			key: 'flags',
			label: 'admin.dash.counter.flags',
			value: counts.openFlagReports,
			href: '/admin/flags',
			attention: counts.openFlagReports > 0
		},
		{
			key: 'outbox',
			label: 'admin.dash.counter.outbox',
			value: counts.pendingOutbox,
			href: '/admin/sync',
			attention: false
		},
		{
			key: 'failedOutbox',
			label: 'admin.dash.counter.failedOutbox',
			value: counts.failedOutbox,
			href: '/admin/sync',
			attention: counts.failedOutbox > 0
		}
	];
}
