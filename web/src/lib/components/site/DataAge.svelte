<script lang="ts">
	import { coarseAge } from '#lib/features/time.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';

	// `ageMs` undefined: not known yet (server render and the first frame, before the page has the
	// server clock); a cached page must never show the age it had when it was rendered.
	let {
		ageMs,
		stale = false,
		live = false
	}: { ageMs: number | null | undefined; stale?: boolean; live?: boolean } = $props();
	const { t } = useI18n();

	const text = $derived.by(() => {
		if (ageMs === undefined) return null;
		if (ageMs === null) return t('site.age.none');
		const { unit, count } = coarseAge(ageMs);
		return t(`site.age.${unit}`, { n: count });
	});
</script>

<div class="text-text-muted flex items-center gap-2 text-[13px] leading-5" data-testid="data-age">
	{#if live && !stale}
		<span class="s-live-badge"><span class="s-dot"></span>{t('site.live')}</span>
	{:else if stale}
		<span
			class="inline-flex min-h-[1.375rem] items-center rounded-full border px-2 text-[11px] font-bold tracking-wide uppercase"
			style="color: var(--warn-t); border-color: var(--warn)">{t('site.stale')}</span
		>
	{/if}
	{#if text === null}
		<SuiSkeleton class="h-4 w-28 rounded" />
	{:else}
		<span>{text}</span>
	{/if}
</div>
