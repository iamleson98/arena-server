<script lang="ts">
	import { goto } from '$app/navigation';
	import Seo from '#lib/components/site/Seo.svelte';
	import LobbyView from '#lib/features/board/LobbyView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t, localized } = useI18n();
</script>

<Seo title={t('play.title')} description={t('play.description')} path="/play" />

<section class="mx-auto flex max-w-[44rem] flex-col gap-4 px-(--gutter) py-6">
	<h1 class="text-text">{t('play.title')}</h1>
	{#if data.arenaUrl}
		<LobbyView
			arenaUrl={data.arenaUrl}
			returnTo={localized('/play')}
			ongame={(id) => goto(localized(`/game/${id}`))}
		/>
	{:else}
		<p role="alert">{t('play.unconfigured')}</p>
	{/if}
</section>
