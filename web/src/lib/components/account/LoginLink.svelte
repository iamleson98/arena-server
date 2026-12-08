<script lang="ts">
	import type { Snippet } from 'svelte';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	// The Lichess sign-in. A full navigation to a route that sets a cookie and redirects:
	// `data-sveltekit-reload` stops SvelteKit from preloading it (a preload would start an OAuth
	// state per hover) and from handling it client side.
	let {
		returnTo,
		fullWidth = false,
		children
	}: { returnTo: string; fullWidth?: boolean; children?: Snippet } = $props();

	const { t } = useI18n();
	const href = $derived(`/auth/login?${new URLSearchParams({ returnTo })}`);
</script>

<SuiButton {href} {fullWidth} size="lg" class="min-h-11" data-sveltekit-reload rel="nofollow">
	{#if children}{@render children()}{:else}{t('account.signIn')}{/if}
</SuiButton>
