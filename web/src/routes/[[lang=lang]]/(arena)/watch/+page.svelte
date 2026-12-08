<script lang="ts">
	import Seo from '#lib/components/site/Seo.svelte';
	import WatchList from '#lib/features/board/WatchList.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t } = useI18n();
</script>

<Seo title={t('play.watch.title')} description={t('play.watch.description')} path="/watch" />

<section class="mx-auto flex max-w-[44rem] flex-col gap-4 px-(--gutter) py-6">
	<h1 class="text-text">{t('play.watch.title')}</h1>
	{#if data.arenaUrl}
		<WatchList arenaUrl={data.arenaUrl} />
	{:else}
		<p role="alert">{t('play.unconfigured')}</p>
	{/if}
</section>
