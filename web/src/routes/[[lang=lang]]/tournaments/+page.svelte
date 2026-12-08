<script lang="ts">
	import { navigating, page } from '$app/state';
	import EmptyState from '#lib/components/site/EmptyState.svelte';
	import ListSkeleton from '#lib/components/site/ListSkeleton.svelte';
	import Pager from '#lib/components/site/Pager.svelte';
	import Segmented from '#lib/components/site/Segmented.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import TournamentCard from '#lib/components/site/TournamentCard.svelte';
	import DataAge from '#lib/components/site/DataAge.svelte';
	import { PERF_KEYS } from '#lib/features/format.js';
	import { breadcrumbs } from '#lib/features/seo.js';
	import { pageCount } from '#lib/features/standings/query.js';
	import { TOURNAMENT_TABS, tournamentsSearch } from '#lib/features/tournaments/query.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const list = $derived(data.list);
	const query = $derived(data.query);
	const { t, localized } = useI18n();

	const base = $derived(localized('/tournaments'));
	const href = (next: Partial<typeof query>) =>
		`${base}${tournamentsSearch({ ...query, page: 1, ...next }, data.defaultTab)}`;
	const pending = $derived(
		navigating.to !== null && navigating.to.url.pathname === page.url.pathname
	);
	const pages = $derived(pageCount(list.paging.total, list.paging.pageSize));
	const age = $derived(list.data.liveComputedAt ?? list.data.standingsComputedAt);
	const jsonLd = $derived([
		breadcrumbs(page.url.origin, data.lang, [
			{ name: t('nav.home'), path: '/' },
			{ name: t('nav.tournaments'), path: '/tournaments' }
		])
	]);
	const chip = (on: boolean) =>
		`inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold transition-colors ${
			on
				? 'border-primary bg-[color-mix(in_srgb,var(--primary)_18%,var(--surface-2))]'
				: 'border-border bg-surface-2 hover:border-primary'
		}`;
</script>

<Seo
	title={t('nav.tournaments')}
	description={t('site.tournaments.description')}
	path="/tournaments"
	{jsonLd}
/>

<div class="s-view mx-auto max-w-[70rem] px-(--gutter) pt-4 md:pt-6" data-testid="tournaments">
	<div class="mb-4 flex flex-wrap items-end justify-between gap-3">
		<h1 class="text-text">{t('nav.tournaments')}</h1>
		<DataAge
			ageMs={age === null ? null : Math.max(0, list.serverNow - age)}
			stale={list.data.stale}
		/>
	</div>

	<Segmented
		label={t('site.tournaments.view')}
		active={query.tab}
		items={TOURNAMENT_TABS.map((tab) => ({
			key: tab,
			label: t(`site.tournaments.tab.${tab}`),
			count: list.counts[tab],
			href: `${base}${tournamentsSearch({ tab }, data.defaultTab)}`
		}))}
	/>

	<div class="my-3.5 flex flex-wrap gap-2" role="group" aria-label={t('site.filters')}>
		<a
			class={chip(query.perf === null && query.kind === null)}
			href={href({ perf: null, kind: null })}
			aria-current={query.perf === null && query.kind === null ? 'true' : undefined}
			data-sveltekit-noscroll>{t('site.filter.all')}</a
		>
		{#each list.perfs as perf (perf)}
			<a
				class={chip(query.perf === perf)}
				href={href({ perf: query.perf === perf ? null : perf })}
				aria-current={query.perf === perf ? 'true' : undefined}
				data-sveltekit-noscroll>{PERF_KEYS[perf] ? t(PERF_KEYS[perf]!) : perf}</a
			>
		{/each}
		{#each ['arena', 'swiss'] as const as kind (kind)}
			<a
				class={chip(query.kind === kind)}
				href={href({ kind: query.kind === kind ? null : kind })}
				aria-current={query.kind === kind ? 'true' : undefined}
				data-sveltekit-noscroll>{t(`site.kind.${kind}`)}</a
			>
		{/each}
	</div>

	{#if pending}
		<ListSkeleton rows={4} height="h-44" />
	{:else if list.items.length === 0}
		<div class="bg-surface border-border rounded-(--radius-card) border">
			<EmptyState message={t('site.tournaments.empty')} />
		</div>
	{:else}
		<ul class="grid gap-3 md:grid-cols-2 lg:grid-cols-3" data-testid="tournament-list">
			{#each list.items as card (card.id)}
				<li class="flex">
					<TournamentCard {card} serverNow={list.serverNow} headingLevel={2} />
				</li>
			{/each}
		</ul>
		<Pager
			page={list.paging.page}
			{pages}
			href={(next) =>
				`${base}${tournamentsSearch({ ...query, page: next }, data.defaultTab)}`}
		/>
	{/if}
</div>
