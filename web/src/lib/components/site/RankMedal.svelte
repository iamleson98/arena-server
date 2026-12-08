<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';

	let { rank }: { rank: number } = $props();
	const { t } = useI18n();
</script>

{#if rank <= 3}
	<span class="s-medal" data-rank={rank} role="img" aria-label={t('site.rank', { rank })}
		>{rank}</span
	>
{:else}
	<span class="text-text-muted grid place-items-center text-[15px] font-bold tabular-nums">
		<span class="sr-only">{t('site.rank', { rank })}</span>
		<span aria-hidden="true">{rank}</span>
	</span>
{/if}
