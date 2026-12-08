<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';

	// Previous / next over a server-paged list; each link is a plain GET of the same page.
	let {
		page,
		pageSize,
		total,
		href
	}: { page: number; pageSize: number; total: number; href: (page: number) => string } = $props();
	const { t } = useI18n();
	const pages = $derived(Math.max(1, Math.ceil(total / pageSize)));
	const link =
		'border-border text-text hover:bg-surface-2 inline-flex min-h-11 items-center rounded-full border px-4 text-sm';
</script>

{#if pages > 1}
	<nav
		class="mt-4 flex items-center justify-between gap-3"
		aria-label={t('adminseason.pager.label')}
	>
		{#if page > 1}
			<a class={link} href={href(page - 1)} rel="prev">{t('adminseason.pager.prev')}</a>
		{:else}
			<span></span>
		{/if}
		<span class="text-text-muted text-sm tabular-nums">
			{t('adminseason.pager.of', { page, pages, total })}
		</span>
		{#if page < pages}
			<a class={link} href={href(page + 1)} rel="next">{t('adminseason.pager.next')}</a>
		{:else}
			<span></span>
		{/if}
	</nav>
{/if}
