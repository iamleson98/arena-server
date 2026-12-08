<script lang="ts">
	import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import { useI18n } from '#lib/i18n/index.js';

	let { page, pages, href }: { page: number; pages: number; href: (page: number) => string } =
		$props();
	const { t } = useI18n();
	const link =
		'border-border hover:border-primary inline-flex min-h-11 items-center gap-1 rounded-xl border px-4 text-sm font-semibold';
</script>

{#if pages > 1}
	<nav class="mt-4 flex items-center justify-between gap-3" aria-label={t('site.pager')}>
		{#if page > 1}
			<a class={link} href={href(page - 1)} rel="prev"
				><ChevronLeftIcon class="size-4" aria-hidden="true" />{t('site.prev')}</a
			>
		{:else}
			<span></span>
		{/if}
		<span class="text-text-muted text-sm tabular-nums">{t('site.pageOf', { page, pages })}</span
		>
		{#if page < pages}
			<a class={link} href={href(page + 1)} rel="next"
				>{t('site.next')}<ChevronRightIcon class="size-4" aria-hidden="true" /></a
			>
		{:else}
			<span></span>
		{/if}
	</nav>
{/if}
