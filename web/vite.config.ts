import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { defineConfig } from 'vite';
import { CSP_DIRECTIVES } from './src/lib/server/http/csp.ts';
import { SUI_SHARED_DEPS } from './sui-shared-deps.ts';

export default defineConfig({
	// sui lives in vendor/sui and is consumed as SOURCE. The `imports` of package.json
	// send #lib/sui, #lib/components/ui, #lib/hooks and #lib/utils.js there, for vite,
	// vitest and TypeScript alike; its imports of shared packages must load this app's
	// copy (sui-shared-deps.ts). Same wiring as class-management/lms-web.
	resolve: {
		dedupe: SUI_SHARED_DEPS
	},
	// Pin the TS transform's tsconfig to THIS app's config: without it rolldown finds
	// vendor/sui/tsconfig.json while transforming the submodule.
	tsconfig: './tsconfig.json',
	optimizeDeps: {
		rolldownOptions: { tsconfig: path.resolve('./tsconfig.json') }
	},
	plugins: [
		tailwindcss(),
		sveltekit({
			// SvelteKit 3 reads its options here (there is no svelte.config.js).
			adapter: adapter(),
			// Hash mode: the inline bootstrap script of each page is allowed by its hash, so
			// the HTML stays identical for every visitor (edge-cacheable); a nonce would not.
			csp: { mode: 'hash', directives: CSP_DIRECTIVES },
			compilerOptions: {
				// Runes mode for the project, except for libraries. Same as sui.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			}
		})
	]
});
