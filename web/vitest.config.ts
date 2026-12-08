import { configDefaults, defineConfig } from 'vitest/config';
import { SUI_SHARED_DEPS } from './sui-shared-deps.ts';

// Timing-sensitive measurements (event-loop lag, step durations) live in the perf files and run
// alone through `bun run test:perf`: under the parallel unit suite they are flaky.
const perfOnly = process.env.PERF === '1';
const perfFiles = [
	'tests/sync/perf.test.ts',
	'tests/standings/perf.test.ts',
	'tests/portal/perf.test.ts'
];

export default defineConfig({
	resolve: { dedupe: SUI_SHARED_DEPS },
	test: {
		environment: 'node',
		env: { LOG_LEVEL: 'silent' },
		include: perfOnly ? perfFiles : ['tests/**/*.test.ts'],
		exclude: perfOnly ? configDefaults.exclude : [...configDefaults.exclude, ...perfFiles]
	}
});
