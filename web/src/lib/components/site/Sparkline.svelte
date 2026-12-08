<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';

	let { ranks }: { ranks: number[] } = $props();
	const { t } = useI18n();
	// Taller bar = better finish; scaled against the worst rank shown.
	const worst = $derived(Math.max(...ranks, 1));
	const text = $derived(ranks.join(', '));
</script>

<svg
	class="text-primary block"
	width={ranks.length * 6}
	height="14"
	role="img"
	aria-label={t('site.bestRanks', { ranks: text })}
>
	{#each ranks as rank, i (i)}
		{@const h = 3 + (1 - (rank - 1) / worst) * 11}
		<rect x={i * 6} y={14 - h} width="4" height={h} rx="1" fill="currentColor" />
	{/each}
</svg>
