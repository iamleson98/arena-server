// Server time: the last server timestamp (`hello.ts`, `n.ts`) plus the monotonic time elapsed
// since it arrived. The device clock is never used for a deadline.

let anchor = null;

export function syncServer(ts) {
  if (Number.isFinite(ts)) anchor = { server: ts, mono: performance.now() };
}

/** Server wall time in ms, or null before the first timestamp. */
export function serverNow() {
  return anchor === null ? null : anchor.server + (performance.now() - anchor.mono);
}

/**
 * Remaining ms of `side` from a clock snapshot `{w, b, run, ts}` (centiseconds, `ts` in server
 * ms). The running side counts down from `ts`.
 */
export function remainingMs(clock, side) {
  const base = (clock[side] ?? 0) * 10;
  if (clock.run !== side || !Number.isFinite(clock.ts)) return Math.max(0, base);
  const now = serverNow();
  return Math.max(0, now === null ? base : base - Math.max(0, now - clock.ts));
}

/** "1:05:09", "4:59", "0:09.4" (tenths under ten seconds). */
export function formatClock(ms) {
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

/** Time control from centiseconds: "3+2", "0.25+0" (15 s), "10+0". */
export function formatControl(initCs, incCs) {
  const mins = initCs / 6000;
  const shown = Number.isInteger(mins) ? String(mins) : String(Math.round(mins * 100) / 100);
  return `${shown}+${Math.round(incCs / 100)}`;
}
