<script lang="ts">
	import { page } from '$app/state';
	import Card from '#lib/components/site/Card.svelte';
	import EmptyState from '#lib/components/site/EmptyState.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import SponsorBlock from '#lib/components/site/SponsorBlock.svelte';
	import { breadcrumbs } from '#lib/features/seo.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t } = useI18n();
	const any = $derived(Object.values(data.sponsors).some((list) => list.length > 0));
	const jsonLd = $derived([
		breadcrumbs(page.url.origin, data.lang, [
			{ name: t('nav.home'), path: '/' },
			{ name: t('nav.sponsors'), path: '/sponsors' }
		])
	]);
</script>

<Seo
	title={t('nav.sponsors')}
	description={t('site.sponsors.description')}
	path="/sponsors"
	{jsonLd}
/>

<div class="s-view mx-auto max-w-[70rem] px-(--gutter) pt-4 md:pt-6" data-testid="sponsors-page">
	<div class="mb-4 flex flex-wrap items-center justify-between gap-3">
		<h1 class="text-text">{t('nav.sponsors')}</h1>
		<span
			class="text-text-muted inline-flex min-h-[1.375rem] items-center rounded-full border px-2 text-[11px] font-bold tracking-wide uppercase"
			>{t('site.sponsored')}</span
		>
	</div>
	{#if any}
		<SponsorBlock sponsors={data.sponsors} />
	{:else}
		<Card><EmptyState message={t('site.sponsors.empty')} /></Card>
	{/if}
</div>
