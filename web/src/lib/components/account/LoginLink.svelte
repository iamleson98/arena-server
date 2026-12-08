<script lang="ts">
	import type { Snippet } from 'svelte';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	// A link to the sign-in page, which sends the person back to `returnTo` afterwards.
	let {
		returnTo,
		fullWidth = false,
		children
	}: { returnTo: string; fullWidth?: boolean; children?: Snippet } = $props();

	const { t, localized } = useI18n();
	const href = $derived(`${localized('/signin')}?${new URLSearchParams({ returnTo })}`);
</script>

<SuiButton {href} {fullWidth} size="lg" class="min-h-11" rel="nofollow">
	{#if children}{@render children()}{:else}{t('account.signIn')}{/if}
</SuiButton>
