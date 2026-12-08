/**
 * Packages both this app and sui depend on. sui is compiled as part of the
 * app, so its imports must resolve to the APP's copy — never to
 * vendor/sui/node_modules. Two copies of a stateful package break silently
 * across the boundary: svelte-sonner's toast queue (toasts never shown),
 * bits-ui's layers, mode-watcher's theme, zod's classes.
 */
export const SUI_SHARED_DEPS = [
	'@internationalized/date',
	'@lucide/svelte',
	'@tanstack/svelte-table',
	'@tanstack/svelte-virtual',
	'bits-ui',
	'cn',
	'embla-carousel-svelte',
	'layerchart',
	'mode-watcher',
	'paneforge',
	'svelte-sonner',
	'tailwind-variants',
	'vaul-svelte',
	'zod'
];
