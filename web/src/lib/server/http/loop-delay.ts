import { monitorEventLoopDelay } from 'node:perf_hooks';

type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>;

// Event-loop delay for the health check: a sampling timer measures how late the loop runs it.
// Node reports each sample as the whole interval between two firings, resolution included, so
// the resolution is subtracted to give the delay itself. Windows of one minute: the health check
// reports the last complete one (or the current one before the first has closed).

const RESOLUTION_MS = 20;
const WINDOW_MS = 60_000;

export interface LoopDelay {
	p99Ms: number;
	maxMs: number;
}

let histogram: IntervalHistogram | undefined;
let last: LoopDelay | undefined;

const delayMs = (nanos: number): number =>
	Math.max(0, Math.round((nanos / 1e6 - RESOLUTION_MS) * 10) / 10);

const read = (h: IntervalHistogram): LoopDelay =>
	h.count === 0
		? { p99Ms: 0, maxMs: 0 }
		: { p99Ms: delayMs(h.percentile(99)), maxMs: delayMs(h.max) };

/** The event-loop delay p99 and max (ms) of the last minute; starts sampling on first use. */
export function loopDelay(): LoopDelay {
	if (!histogram) {
		const h = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
		h.enable();
		setInterval(() => {
			last = read(h);
			h.reset();
		}, WINDOW_MS).unref();
		histogram = h;
	}
	return last ?? read(histogram);
}
