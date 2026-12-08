<script lang="ts">
	import { browser } from '$app/env';
	import { goto, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import Seo from '#lib/components/site/Seo.svelte';
	import AcceptView from '#lib/features/board/AcceptView.svelte';
	import { rememberDevUser } from '#lib/features/board/portal.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t, localized } = useI18n();
	if (browser) rememberDevUser(page.url.searchParams);

	// The token travels only in the fragment (never sent to a server); it is read once and taken
	// out of the address so it does not stay in the history.
	let token = $state<string | null>(null);
	let read = $state(false);
	$effect(() => {
		const hash = page.url.hash.replace(/^#/, '');
		if (/^[0-9a-f]{32}$/.test(hash)) {
			token = hash;
			replaceState(page.url.pathname + page.url.search, {});
		}
		read = true;
	});
</script>

<Seo title={t('play.accept.title')} description={t('play.accept.body')} path="/c" noindex />

<section class="mx-auto flex max-w-[44rem] flex-col gap-4 px-(--gutter) py-6">
	{#if !data.arenaUrl}
		<p role="alert">{t('play.unconfigured')}</p>
	{:else if read}
		<AcceptView
			arenaUrl={data.arenaUrl}
			{token}
			returnTo={localized('/c')}
			ongame={(id) => goto(localized(`/game/${id}`))}
		/>
	{/if}
</section>
