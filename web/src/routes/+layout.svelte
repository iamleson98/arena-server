<script lang="ts">
	import '../app.css';
	import { onNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { setSuiStrings } from '#lib/sui/strings.js';
	import { setI18n } from '#lib/i18n/index.js';
	import { suiStrings } from '#lib/i18n/sui-strings.js';
	import AnnouncementBanner from '#lib/components/site/AnnouncementBanner.svelte';
	import StaleBanner from '#lib/components/site/StaleBanner.svelte';
	import BottomTabBar from '#lib/components/BottomTabBar.svelte';
	import Footer from '#lib/components/Footer.svelte';
	import TopBar from '#lib/components/TopBar.svelte';
	import { MeStore, setMe } from '#lib/features/me.svelte.js';
	import { SeasonStatus, setSeasonStatus } from '#lib/features/season-status.svelte.js';

	let { children, data } = $props();

	// The admin console sits outside `[[lang]]`: its layout load names the language (`?lang=`).
	const admin = $derived(page.route.id?.startsWith('/admin') === true);
	const i18n = setI18n(() => (admin ? (page.data.lang ?? data.lang) : data.lang));
	// sui's own copy (select placeholders, table labels...) in the page's language
	setSuiStrings(() => suiStrings(i18n));

	// svelte-ignore state_referenced_locally
	const status = setSeasonStatus(
		new SeasonStatus(data.shell.banner.serverNow, data.shell.banner.season?.status ?? null)
	);
	const me = setMe(new MeStore());

	// The admin console has its own shell and never polls: only a person's own request keeps an
	// admin session alive (src/lib/admin/README.md rule 7).
	$effect(() => {
		if (admin) return;
		void me.load();
		return status.start();
	});

	// Page changes cross-fade through the View Transitions API; the bars carry their own
	// `view-transition-name`, so only the content swaps. No support or reduced motion: instant.
	$effect(() => {
		const root = document.documentElement;
		if ('startViewTransition' in document) root.setAttribute('data-vt-ok', '');
		// tells tests (and nothing else) that the app has hydrated and its handlers are attached
		root.setAttribute('data-hydrated', '');
	});
	onNavigate((navigation) => {
		if (
			!document.startViewTransition ||
			matchMedia('(prefers-reduced-motion: reduce)').matches
		) {
			return;
		}
		const root = document.documentElement;
		return new Promise((resolve) => {
			root.dataset.vt = 'nav';
			const transition = document.startViewTransition(async () => {
				resolve();
				await navigation.complete;
			});
			void transition.finished.finally(() => delete root.dataset.vt);
		});
	});
</script>

<a
	href="#main"
	class="bg-surface text-text sr-only z-50 rounded-md px-4 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
>
	{i18n.t('a11y.skipToContent')}
</a>
{#if !admin}
	<TopBar />
	<StaleBanner />
	<AnnouncementBanner announcement={data.shell.announcement} />
{/if}
<main id="main">
	{@render children()}
</main>
{#if !admin}
	<Footer />
	<div
		class="md:hidden"
		style="height: calc(4rem + env(safe-area-inset-bottom))"
		aria-hidden="true"
	></div>
	<BottomTabBar />
{/if}
