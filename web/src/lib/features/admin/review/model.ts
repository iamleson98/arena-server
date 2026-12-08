import type { FinaliseBlock } from '#lib/server/season/index.js';

// What the review page is made of (types only; `load.server.ts` builds it from the mirror). The
// finalise checklist turns the guard's reasons into rows: each precondition is either met or
// carries the exact reason it is not.

export type { FinaliseBlock };

/** The preconditions of finalising, in the order an owner works through them. */
export const CHECKLIST = [
	{ id: 'in_review', blocks: ['not_in_review'] },
	{ id: 'frozen', blocks: ['not_frozen'] },
	{ id: 'window', blocks: ['review_window_too_short', 'review_window_not_elapsed'] },
	{ id: 'settled', blocks: ['tournament_not_settled'] },
	{ id: 'resync', blocks: ['final_resync_not_recent'] },
	{ id: 'bracket', blocks: ['bracket_pending'] },
	{ id: 'appeals', blocks: ['appeals_open'] },
	{ id: 'ties', blocks: ['podium_unresolved'] }
] as const satisfies readonly { id: string; blocks: readonly FinaliseBlock[] }[];

export type ChecklistId = (typeof CHECKLIST)[number]['id'];

export interface ChecklistRow {
	id: ChecklistId;
	ok: boolean;
	/** The blocks of the guard that fail this row (empty when it passes). */
	blocks: readonly FinaliseBlock[];
}

/** One row per precondition: `ok` unless one of its blocks is among the guard's reasons. */
export function checklistOf(blocks: readonly FinaliseBlock[]): ChecklistRow[] {
	return CHECKLIST.map((row) => {
		const failing = row.blocks.filter((block) => blocks.includes(block));
		return { id: row.id, ok: failing.length === 0, blocks: failing };
	});
}

export interface PodiumNames {
	places: { place: number; userId: number }[];
	ties: { place: number; userIds: number[] }[];
}

export interface HistoryEntry {
	seq: number;
	at: number;
	actor: string;
	action: string;
	target: string | null;
	/** The user the entry is about, when its target is one (`user:<id>`). */
	targetUserId: number | null;
	/** `podium.provisional_changed` carries the podium before and after. */
	from: PodiumNames | null;
	to: PodiumNames | null;
	reason: string | null;
}

export interface TrophyRow {
	id: string;
	userId: number;
	rank: number;
	shared: boolean;
	awardedAt: number;
	revokedAt: number | null;
	reason: string | null;
}

export interface WatchRow {
	userId: number;
	rank: number;
	nextCheckAt: number;
	watchUntil: number;
	flags: string[];
}

export interface Suggestion {
	rank: number;
	userId: number;
	standingRank: number;
}

/** The finalist report's metrics, in column order; each has a label, a tooltip and a "what to look for". */
export const METRICS = [
	'games',
	'opponents',
	'share',
	'repeated',
	'short',
	'movetime',
	'accuracy',
	'age',
	'overlap'
] as const;
export type MetricId = (typeof METRICS)[number];

/** Milliseconds as seconds with one decimal ("3.4"); a dash when unknown. */
export const seconds = (ms: number | null): string => (ms === null ? '-' : (ms / 1000).toFixed(1));

/** Standard deviation in seconds from a variance in ms squared. */
export const stdSeconds = (varianceMs2: number | null): string =>
	varianceMs2 === null ? '-' : (Math.sqrt(varianceMs2) / 1000).toFixed(1);

export const percent = (share: number): string => `${Math.round(share * 100)}%`;

const DAY_MS = 86_400_000;
/** Whole days between an account's creation and a moment; null when the creation is unknown. */
export const ageDays = (createdAt: number | null, at: number): number | null =>
	createdAt === null ? null : Math.max(0, Math.floor((at - createdAt) / DAY_MS));
