// Server time: the last server timestamp (`hello.ts`, `n.ts`) plus the monotonic time elapsed
// since it arrived. The device clock is never used for a deadline (AGENTS.md "Time").
import type { Side } from './protocol.ts';

/** A monotonic millisecond source; `performance.now` in the browser, a fake in tests. */
export type Monotonic = () => number;

export const defaultMonotonic: Monotonic = () => performance.now();

export class ServerClock {
	#anchor: { server: number; mono: number } | null = null;
	readonly #mono: Monotonic;

	constructor(mono: Monotonic = defaultMonotonic) {
		this.#mono = mono;
	}

	/** Adopts a server wall-clock timestamp (ms). */
	sync(ts: number): void {
		if (Number.isFinite(ts)) this.#anchor = { server: ts, mono: this.#mono() };
	}

	get synced(): boolean {
		return this.#anchor !== null;
	}

	/** Server wall time in ms, or null before the first timestamp. */
	now(): number | null {
		const anchor = this.#anchor;
		return anchor === null ? null : anchor.server + (this.#mono() - anchor.mono);
	}

	/** The monotonic time now, for countdowns that started at a local instant. */
	mono(): number {
		return this.#mono();
	}
}

/** A clock snapshot: centiseconds exact at `ts` (server ms); `run` counts down from `ts`. */
export type ClockSnapshot = { w: number; b: number; run: Side | null; ts: number | null };

/**
 * The stopped clocks of a finished game after `ply` plies: both start at `init`, and `clk[i]` is
 * the mover's clock after ply `i + 1` (white moves the odd plies), all centiseconds.
 */
export function clockAfterPly(init: number, clk: readonly number[], ply: number): ClockSnapshot {
	const clock: ClockSnapshot = { w: init, b: init, run: null, ts: null };
	for (let i = 0; i < ply && i < clk.length; i++) clock[i % 2 === 0 ? 'w' : 'b'] = clk[i]!;
	return clock;
}

/** Remaining ms of `side` at server time `now` (null: not synced yet, the snapshot as is). */
export function remainingMs(clock: ClockSnapshot, side: Side, now: number | null): number {
	const base = clock[side] * 10;
	if (clock.run !== side || clock.ts === null || now === null) return Math.max(0, base);
	return Math.max(0, base - Math.max(0, now - clock.ts));
}

/** "1:05:09", "4:59", "0:09.4" (tenths under ten seconds). */
export function formatClock(ms: number): string {
	const total = Math.max(0, ms);
	if (total < 10_000) {
		const tenths = Math.floor(total / 100);
		return `0:0${Math.floor(tenths / 10)}.${tenths % 10}`;
	}
	const s = Math.floor(total / 1000);
	const hours = Math.floor(s / 3600);
	const mins = Math.floor((s % 3600) / 60);
	const secs = String(s % 60).padStart(2, '0');
	return hours > 0 ? `${hours}:${String(mins).padStart(2, '0')}:${secs}` : `${mins}:${secs}`;
}

/**
 * Milliseconds until `formatClock` shows another value for a clock counting down from `ms`: the next
 * tenth under 10 s, the next whole second above. A ticking clock sleeps exactly that long (plus one
 * millisecond, to land past the boundary) instead of polling every 100 ms.
 */
export function msUntilNextDigit(ms: number): number {
	const total = Math.max(0, ms);
	if (total === 0) return 1000;
	return (total <= 10_000 ? total % 100 : total % 1000) + 1;
}

/** Time control from centiseconds: "5+3", "0.25+0" (15 s), "10+5". */
export function formatControl(initCs: number, incCs: number): string {
	const mins = initCs / 6000;
	const shown = Number.isInteger(mins) ? String(mins) : String(Math.round(mins * 100) / 100);
	return `${shown}+${Math.round(incCs / 100)}`;
}
