<script lang="ts">
	import { onMount } from 'svelte';
	import { useSeasonStatus } from '#lib/features/season-status.svelte.js';
	import { compactUnits } from '#lib/features/time.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { SeasonBanner } from '#lib/server/portal/types.js';
	import LiveDot from './LiveDot.svelte';

	let { banner }: { banner: SeasonBanner } = $props();
	const { t, localized } = useI18n();
	const status = useSeasonStatus();

	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});
	const season = $derived(banner.season);
	const left = $derived(
		banner.countdown?.target == null
			? null
			: banner.countdown.target - (mounted && status ? status.now() : banner.serverNow)
	);
	const text = $derived(
		season === null
			? null
			: left !== null &&
				  left > 0 &&
				  (season.status === 'live' || season.status === 'scheduled')
				? compactUnits(left)
						.map((x) => t(`site.short.${x.unit}`, { n: x.n }))
						.join(' ')
				: t(`site.status.${season.status}`)
	);
</script>

{#if season && text}
	<a
		href={localized('/')}
		class="bg-surface-2 border-border text-text inline-flex min-h-8 max-[360px]:hidden md:max-xl:hidden items-center gap-1.5 rounded-full border px-2.5 text-xs font-semibold whitespace-nowrap tabular-nums"
		aria-label={t('site.chip.label', { season: season.name, time: text })}
		data-testid="season-chip"
	>
		{#if season.status === 'live'}<LiveDot />{/if}
		<span class="hidden sm:inline">{season.name} ·</span>
		<span>{text}</span>
	</a>
{/if}
