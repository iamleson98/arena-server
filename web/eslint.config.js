import prettier from 'eslint-config-prettier';
import js from '@eslint/js';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';
import tseslint from 'typescript-eslint';

export default tseslint.config(
	// ── Ignored trees ─────────────────────────────────────────────────
	// Build output, kit internals, test artifacts, generated migrations and the
	// VENDORED sui git submodule (vendor/sui), whose quality is sui's own.
	{
		ignores: [
			'build/',
			'coverage/',
			'.svelte-kit/',
			'node_modules/',
			'playwright-report/',
			'test-results/',
			'drizzle/',
			'vendor/**',
			'data/**',
			'tests/e2e/screenshots-*/**'
		]
	},

	// ── Base: plain JS (config files, scripts) ─────────────────────────
	js.configs.recommended,
	{
		// browser + node globals for every file type (config scripts run in
		// Node, components run in the browser) — the official svelte template
		// setup. Fixes no-undef on DOM types inside .svelte files.
		languageOptions: {
			globals: { ...globals.browser, ...globals.node }
		}
	},

	// ── TypeScript (app code — .ts and .svelte.ts runes modules) ───────
	...tseslint.configs.recommended,

	// ── Svelte components ──────────────────────────────────────────────
	...svelte.configs['flat/recommended'],
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				parser: tseslint.parser,
				// Recognize the runes + snippets syntax the app uses.
				svelteFeatures: {
					experimentalRunes: true,
					experimentalGenerics: false
				}
			}
		}
	},

	// Root-mounted app: paths.base is always empty, locale links are built
	// with localized(), so plain hrefs are fine.
	{
		rules: {
			'svelte/no-navigation-without-resolve': 'off'
		}
	},

	// ── Project rules (zero-warning budget: `eslint . --max-warnings 0`) ─
	{
		rules: {
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/no-unused-vars': [
				'error',
				{ argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
			],
			'svelte/no-unused-svelte-ignore': 'error',
			'svelte/require-event-prefix': 'error',
			'svelte/no-top-level-browser-globals': 'error',
			'svelte/prefer-derived-over-derived-by': 'error',
			// {@html} is banned (AGENTS.md): text rendering only.
			'svelte/no-at-html-tags': 'error',
			'no-console': ['error', { allow: ['warn', 'error'] }]
		}
	},
	{
		files: ['scripts/**', 'vite.config.ts', 'e2e/**', 'tests/**'],
		rules: {
			'no-console': 'off'
		}
	},
	{
		// k6 load scripts: run by k6 (its own modules and globals), never by Node
		files: ['scripts/load/*.js'],
		languageOptions: { globals: { __ENV: 'readonly', __ITER: 'readonly', __VU: 'readonly' } }
	},

	// Prettier compatibility must come last.
	prettier
);
