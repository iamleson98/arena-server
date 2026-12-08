// Preloaded into `node build` during a load run (`node --import ./scripts/load/loop-monitor.mjs build`):
// appends the event-loop delay p99 and the RSS, both in ms/MB, to LOOP_MONITOR_FILE every 5 s and
// resets the histogram, so each line covers the last 5 s.
import { appendFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const file = process.env.LOOP_MONITOR_FILE;
if (file) {
	const histogram = monitorEventLoopDelay({ resolution: 1 });
	histogram.enable();
	setInterval(() => {
		const p99 = (histogram.percentile(99) / 1e6).toFixed(1);
		const max = (histogram.max / 1e6).toFixed(1);
		const rss = (process.memoryUsage.rss() / 1048576).toFixed(0);
		appendFileSync(
			file,
			`${new Date().toISOString()} p99=${p99}ms max=${max}ms rss=${rss}MB\n`
		);
		histogram.reset();
	}, 5000).unref();
}
