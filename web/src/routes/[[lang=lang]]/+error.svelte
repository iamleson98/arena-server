<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { SuiButton } from '#lib/sui/button/index.js';
	import Seo from '#lib/components/site/Seo.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	const { t, localized } = useI18n();
	const notFound = $derived(page.status === 404);
</script>

<Seo
	title={notFound ? t('site.error.notFound.title') : t('site.error.title')}
	description={t('app.tagline')}
	path={page.url.pathname}
	noindex
/>

<section
	class="mx-auto flex max-w-[70rem] flex-col items-center gap-4 px-(--gutter) py-16 text-center"
	data-testid="error-page"
>
	<p class="text-text-muted text-sm font-semibold tabular-nums">{page.status}</p>
	<h1 class="text-text">{notFound ? t('site.error.notFound.title') : t('site.error.title')}</h1>
	<p class="text-text-muted max-w-md">
		{notFound ? t('site.error.notFound.body') : t('site.error.body')}
	</p>
	<div class="flex flex-wrap justify-center gap-2.5">
		{#if !notFound}
			<SuiButton class="min-h-11" onclick={() => invalidateAll()}>{t('site.retry')}</SuiButton
			>
		{/if}
		<SuiButton href={localized('/')} variant="outline" class="min-h-11"
			>{t('site.goHome')}</SuiButton
		>
	</div>
</section>
