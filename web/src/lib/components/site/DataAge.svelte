<script lang="ts">
	import { coarseAge } from '#lib/features/time.js';
	import { useI18n } from '#lib/i18n/index.js';

	let {
		ageMs,
		stale = false,
		live = false
	}: { ageMs: number | null; stale?: boolean; live?: boolean } = $props();
	const { t } = useI18n();

	const text = $derived.by(() => {
		if (ageMs === null) return t('site.age.none');
		const { unit, count } = coarseAge(ageMs);
		return t(`site.age.${unit}`, { n: count });
	});
</script>

<p class="text-text-muted flex items-center gap-2 text-[13px] leading-5" data-testid="data-age">
	{#if live && !stale}
		<span class="s-live-badge"><span class="s-dot"></span>{t('site.live')}</span>
	{:else if stale}
		<span
			class="inline-flex min-h-[1.375rem] items-center rounded-full border px-2 text-[11px] font-bold tracking-wide uppercase"
			style="color: var(--warn-t); border-color: var(--warn)">{t('site.stale')}</span
		>
	{/if}
	<span>{text}</span>
</p>
