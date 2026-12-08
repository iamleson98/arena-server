<script lang="ts">
	import MoonIcon from '@lucide/svelte/icons/moon';
	import SunIcon from '@lucide/svelte/icons/sun';
	import { useI18n } from '#lib/i18n/index.js';
	import { theme } from '#lib/theme.svelte.js';

	const { t } = useI18n();

	$effect(() => theme.sync());

	// The whole page cross-fades (260 ms) when the browser supports View Transitions.
	function toggle() {
		if (
			!document.startViewTransition ||
			matchMedia('(prefers-reduced-motion: reduce)').matches
		) {
			theme.toggle();
			return;
		}
		const root = document.documentElement;
		root.dataset.vt = 'theme';
		void document
			.startViewTransition(() => theme.toggle())
			.finished.finally(() => delete root.dataset.vt);
	}

	const label = $derived(theme.current === 'dark' ? t('theme.toLight') : t('theme.toDark'));
</script>

<button
	type="button"
	class="text-text-muted hover:text-text inline-flex size-11 items-center justify-center rounded-full transition-colors"
	aria-label={label}
	title={label}
	onclick={toggle}
>
	{#if theme.current === 'dark'}
		<SunIcon class="size-5" aria-hidden="true" />
	{:else}
		<MoonIcon class="size-5" aria-hidden="true" />
	{/if}
</button>
