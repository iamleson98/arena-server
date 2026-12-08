// Pure time helpers for countdowns and ages. Deadlines come from the server clock: an `Anchor`
// pairs one server instant with the monotonic clock reading taken when it arrived, so the device
// clock (which a user can change) never decides anything.

export interface Anchor {
	/** Server epoch ms at the moment the response was received. */
	server: number;
	/** `performance.now()` at that moment. */
	perf: number;
}

export interface Parts {
	days: number;
	hours: number;
	minutes: number;
	seconds: number;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The server's current time as estimated from an anchor and the monotonic clock. */
export const serverNowAt = (anchor: Anchor, perfNow: number): number =>
	anchor.server + Math.max(0, perfNow - anchor.perf);

/** The better of two anchors: a reply that spent less time in flight is closer to the server. */
export const anchorFromReply = (
	serverNow: number,
	sentPerf: number,
	receivedPerf: number
): Anchor => ({
	// The server stamped the reply about halfway through the round trip.
	server: serverNow,
	perf: sentPerf + (receivedPerf - sentPerf) / 2
});

/** Whole days, hours, minutes and seconds left (never negative). */
export function splitDuration(ms: number): Parts {
	const left = Math.max(0, Math.floor(ms / SECOND) * SECOND);
	return {
		days: Math.floor(left / DAY),
		hours: Math.floor((left % DAY) / HOUR),
		minutes: Math.floor((left % HOUR) / MINUTE),
		seconds: Math.floor((left % MINUTE) / SECOND)
	};
}

export const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Tile text: days can exceed two digits, the rest are two. */
export const tileText = (parts: Parts): [string, string, string, string] => [
	String(parts.days).length >= 2 ? String(parts.days) : pad2(parts.days),
	pad2(parts.hours),
	pad2(parts.minutes),
	pad2(parts.seconds)
];

/** Whole minutes of age, for "updated 4 minutes ago". */
export const ageMinutes = (ms: number): number => Math.max(0, Math.floor(ms / MINUTE));

export type AgeUnit = 'seconds' | 'minutes' | 'hours' | 'days';

/** A coarse age: the largest unit that fits, with its count. */
export function coarseAge(ms: number): { unit: AgeUnit; count: number } {
	const value = Math.max(0, ms);
	if (value < MINUTE) return { unit: 'seconds', count: Math.floor(value / SECOND) };
	if (value < HOUR) return { unit: 'minutes', count: Math.floor(value / MINUTE) };
	if (value < DAY) return { unit: 'hours', count: Math.floor(value / HOUR) };
	return { unit: 'days', count: Math.floor(value / DAY) };
}

/** Milliseconds until the next whole-second boundary of a countdown to `target`. */
export const untilNextTick = (target: number, now: number): number => {
	const left = target - now;
	if (left <= 0) return SECOND;
	const rest = left % SECOND;
	return rest === 0 ? SECOND : rest;
};

export type CompactUnit = 'days' | 'hours' | 'minutes';

/** The two largest non-zero units of a duration ("2 days 3 hours"); at least one minute. */
export function compactUnits(ms: number): { unit: CompactUnit; n: number }[] {
	const { days, hours, minutes } = splitDuration(ms);
	const all: { unit: CompactUnit; n: number }[] = [
		{ unit: 'days', n: days },
		{ unit: 'hours', n: hours },
		{ unit: 'minutes', n: minutes }
	];
	const out = all.filter((x) => x.n > 0).slice(0, 2);
	return out.length > 0 ? out : [{ unit: 'minutes', n: 1 }];
}
