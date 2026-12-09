<script lang="ts">
	import { goto } from '$app/navigation';
	import { navigating, page } from '$app/state';
	import MirrorStale from '#lib/components/site/MirrorStale.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import GameView from '#lib/features/board/GameView.svelte';
	import ReplayView from '#lib/features/board/ReplayView.svelte';
	import { breadcrumbs } from '#lib/features/seo.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';

	let { data } = $props();
	const { t, localized } = useI18n();
	// another game is loading (a link from a profile, a rematch): its skeleton, not this game
	const title = $derived(t('play.game.title', { id: data.id }));
	// a replay is a stable page: it names its place in the site
	const jsonLd = $derived(
		data.replay
			? [
					breadcrumbs(page.url.origin, data.lang, [
						{ name: t('nav.home'), path: '/' },
						{ name: title, path: `/game/${data.id}` }
					])
				]
			: []
	);
	const pending = $derived(
		navigating.to?.route.id === page.route.id &&
			navigating.to.url.pathname !== page.url.pathname
	);
</script>

<Seo {title} description={t('play.game.description')} path={`/game/${data.id}`} noindex {jsonLd} />

<section class="mx-auto flex max-w-[70rem] flex-col gap-4 px-(--gutter) py-4 md:py-6">
	<h1 class="sr-only">{title}</h1>
	{#if pending}
		<div
			role="status"
			aria-busy="true"
			aria-label={t('site.loading')}
			class="flex max-w-[34rem] flex-col gap-2"
		>
			<SuiSkeleton class="h-12 w-full rounded-lg" />
			<SuiSkeleton class="aspect-square w-full rounded-md" />
			<SuiSkeleton class="h-12 w-full rounded-lg" />
		</div>
	{:else if data.replay}
		<ReplayView game={data.replay} pgnHref={`/game/${data.id}/pgn`} />
	{:else}
		<MirrorStale mirror={data.mirror} />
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
	{/if}
</section>
