import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import { cspDirectives } from './src/lib/server/http/csp.ts';
import { SUI_SHARED_DEPS } from './sui-shared-deps.ts';

export default defineConfig(({ mode }) => {
	// PUBLIC_ARENA_URL (the arena game server) joins the CSP connect-src at build time; set the
	// same value when the built server runs (the pages read it from there).
	const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
	// Dev only (scripts/arena-dev.ts): the dev server proxies `/__arena/*` to the arena's TLS
	// listener, so the browser needs no trust for its self-signed certificate.
	const arenaProxy = env.ARENA_DEV_PROXY;
	return {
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
		server: arenaProxy
			? {
					proxy: {
						'/__arena': {
							target: arenaProxy,
							ws: true,
							secure: false,
							rewrite: (url: string) => url.replace(/^\/__arena/, '')
						}
					}
				}
			: undefined,
		plugins: [
			tailwindcss(),
			sveltekit({
				// SvelteKit 3 reads its options here (there is no svelte.config.js).
				adapter: adapter(),
				// Hash mode: the inline bootstrap script of each page is allowed by its hash, so
				// the HTML stays identical for every visitor (edge-cacheable); a nonce would not.
				csp: { mode: 'hash', directives: cspDirectives(env.PUBLIC_ARENA_URL) },
				compilerOptions: {
					// Runes mode for the project, except for libraries. Same as sui.
					runes: ({ filename }) =>
						filename.split(/[/\\]/).includes('node_modules') ? undefined : true
				}
			})
		]
	};
});
