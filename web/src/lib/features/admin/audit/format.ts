/** Lines of plain text for an audit payload: a `changes` diff as `field: from -> to`, the rest as JSON. */

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const show = (value: unknown): string =>
	typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? 'null');

const isDiff = (value: unknown): value is { from: unknown; to: unknown } =>
	isRecord(value) && 'from' in value && 'to' in value;

export function describePayload(payload: Record<string, unknown>): string {
	const { changes, ...rest } = payload;
	const lines: string[] = [];
	if (isRecord(changes) && Object.values(changes).every(isDiff)) {
		for (const [field, diff] of Object.entries(changes)) {
			const d = diff as { from: unknown; to: unknown };
			lines.push(`${field}: ${show(d.from)} -> ${show(d.to)}`);
		}
	} else if (changes !== undefined) {
		return JSON.stringify(payload, null, 2);
	}
	if (Object.keys(rest).length > 0 || lines.length === 0) {
		lines.push(JSON.stringify(rest, null, 2));
	}
	return lines.join('\n');
}

export type AuditFilters = { page: number; actor?: string; action?: string };

const PAGE_MAX = 100_000;

/** The query string of the audit page (`?page=&actor=&action=`), tolerant of anything typed. */
export function readAuditFilters(params: URLSearchParams): AuditFilters {
	const page = Number.parseInt(params.get('page') ?? '1', 10);
	const clean = (name: string, max: number): string | undefined => {
		const value = (params.get(name) ?? '').trim().slice(0, max);
		return value === '' ? undefined : value;
	};
	return {
		page: Number.isFinite(page) && page >= 1 ? Math.min(page, PAGE_MAX) : 1,
		actor: clean('actor', 64),
		action: clean('action', 80)
	};
}

/** The same filters as a query string (language kept by the caller). */
export function auditQuery(filters: AuditFilters, page: number): string {
	const query = new URLSearchParams();
	if (page > 1) query.set('page', String(page));
	if (filters.actor) query.set('actor', filters.actor);
	if (filters.action) query.set('action', filters.action);
	return query.toString();
}
