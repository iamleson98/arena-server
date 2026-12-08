<script lang="ts">
	import { goto } from '$app/navigation';
	import Seo from '#lib/components/site/Seo.svelte';
	import GameView from '#lib/features/board/GameView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t, localized } = useI18n();
</script>

<Seo
	title={t('play.game.title', { id: data.id })}
	description={t('play.game.description')}
	path={`/game/${data.id}`}
	noindex
/>

<section class="mx-auto flex max-w-[70rem] flex-col gap-4 px-(--gutter) py-4 md:py-6">
	<h1 class="sr-only">{t('play.game.title', { id: data.id })}</h1>
	{#if data.arenaUrl}
		<GameView
			id={data.id}
			arenaUrl={data.arenaUrl}
			returnTo={localized(`/game/${data.id}`)}
			ongame={(id) => goto(localized(`/game/${id}`))}
		/>
	{:else}
		<p role="alert">{t('play.unconfigured')}</p>
	{/if}
</section>
