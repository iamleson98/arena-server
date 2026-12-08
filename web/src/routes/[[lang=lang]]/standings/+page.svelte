<script lang="ts">
	import SearchIcon from '@lucide/svelte/icons/search';
	import type { Component } from 'svelte';
	import { goto } from '$app/navigation';
	import { navigating, page } from '$app/state';
	import DataAge from '#lib/components/site/DataAge.svelte';
	import EmptyState from '#lib/components/site/EmptyState.svelte';
	import ListSkeleton from '#lib/components/site/ListSkeleton.svelte';
	import Pager from '#lib/components/site/Pager.svelte';
	import Segmented from '#lib/components/site/Segmented.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import StandingRow from '#lib/components/site/StandingRow.svelte';
	import type { TableRow } from '#lib/components/site/StandingsTable.svelte';
	import { useMe } from '#lib/features/me.svelte.js';
	import { breadcrumbs } from '#lib/features/seo.js';
	import {
		STANDINGS_TABS,
		pageCount,
		rowFor,
		standingsSearch
	} from '#lib/features/standings/query.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const model = $derived(data.standings);
	const query = $derived(data.query);
	const { t, localized } = useI18n();
	const me = useMe();

	const base = $derived(localized('/standings'));
	const href = (next: Partial<typeof query>) =>
		`${base}${standingsSearch({ ...query, page: 1, ...next })}`;
	const den = $derived(model.pointsDen ?? 1);
	const view = $derived(
		model.rows.map((row): TableRow => {
			const shown = rowFor(row, query.tab, den);
			return {
				userId: row.userId,
				username: row.username,
				title: row.title,
				band: row.band,
				rank: shown.rank,
				points: shown.points,
				countedCount: row.countedCount,
				bestRanks: row.bestRanks,
				delta: shown.delta,
				provisional: shown.provisional,
				me: row.userId === me.user?.lichessId
			};
		})
	);
	const pending = $derived(
		navigating.to !== null && navigating.to.url.pathname === page.url.pathname
	);
	const liveAt = $derived(model.data.liveComputedAt ?? model.data.standingsComputedAt);
	const ageMs = $derived(liveAt === null ? null : Math.max(0, model.serverNow - liveAt));
	const pages = $derived(pageCount(model.paging.total, model.paging.pageSize));

	// The desktop table (tanstack, virtual list) is a separate chunk that phones never download:
	// it loads once the viewport is at least 768 px wide; until then the card list shows.
	let Table = $state<Component<{ rows: TableRow[]; caption: string }> | null>(null);
	$effect(() => {
		const wide = matchMedia('(min-width: 48rem)');
		const load = async () => {
			if (!wide.matches || Table) return;
			Table = (await import('#lib/components/site/StandingsTable.svelte')).default;
		};
		void load();
		wide.addEventListener('change', load);
		return () => wide.removeEventListener('change', load);
	});

	let term = $derived(query.q);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const search = (value: string, delay: number) => {
		clearTimeout(timer);
		timer = setTimeout(
			() => goto(href({ q: value.trim() }), { replace: true, reset: false }),
			delay
		);
	};
	const jsonLd = $derived([
		breadcrumbs(page.url.origin, data.lang, [
			{ name: t('nav.home'), path: '/' },
			{ name: t('nav.standings'), path: '/standings' }
		])
	]);
</script>

<Seo
	title={t('nav.standings')}
	description={t('site.standings.description')}
	path="/standings"
	{jsonLd}
/>

<div class="s-view mx-auto max-w-[70rem] px-(--gutter) pt-4 md:pt-6" data-testid="standings">
	<div class="mb-4 flex flex-wrap items-end justify-between gap-3">
		<div>
			<h1 class="text-text">{t('nav.standings')}</h1>
			{#if model.season}<p class="text-text-muted">{model.season.name}</p>{/if}
		</div>
		<DataAge {ageMs} stale={model.data.stale} live={model.live !== null} />
	</div>

	<div class="mb-3.5 flex flex-wrap gap-2.5">
		<Segmented
			label={t('site.standings.view')}
			active={query.tab}
			items={STANDINGS_TABS.map((tab) => ({
				key: tab,
				label: t(`site.tab.${tab}`),
				href: `${base}${standingsSearch({ tab, q: query.q })}`
			}))}
		/>
		<form
			role="search"
			method="get"
			action={base}
			class="bg-surface-2 border-border text-text-muted focus-within:outline-ring flex min-h-11 flex-[1_1_14rem] items-center gap-2 rounded-xl border px-3 focus-within:outline-2 focus-within:outline-offset-2"
			onsubmit={(event) => {
				event.preventDefault();
				search(term, 0);
			}}
		>
			<SearchIcon class="size-5 flex-none" aria-hidden="true" />
			{#if query.tab !== 'overall'}<input type="hidden" name="tab" value={query.tab} />{/if}
			{#if query.band}<input type="hidden" name="band" value={query.band} />{/if}
			<input
				type="search"
				name="q"
				bind:value={term}
				oninput={() => search(term, 350)}
				placeholder={t('site.search')}
				aria-label={t('site.search')}
				autocomplete="off"
				maxlength="40"
				class="text-text placeholder:text-text-muted min-h-[2.625rem] min-w-0 flex-1 bg-transparent outline-none"
			/>
		</form>
	</div>

	{#if query.tab === 'bands'}
		<div class="mb-3.5">
			<Segmented
				label={t('site.standings.bands')}
				active={query.band}
				items={model.bands.map((band) => ({
					key: band.key,
					label: band.key,
					count: band.count,
					href: `${base}${standingsSearch({ tab: 'bands', band: band.key, q: query.q })}`
				}))}
			/>
		</div>
	{/if}

	{#if query.tab === 'live'}
		<p class="text-text-muted mb-3 text-sm">{t('site.standings.liveNote')}</p>
	{/if}

	{#if pending}
		<ListSkeleton rows={8} />
	{:else if view.length === 0}
		<div class="bg-surface border-border rounded-(--radius-card) border">
			<EmptyState message={query.q ? t('site.standings.noMatch') : t('site.standings.empty')}>
				{#if query.q}
					<a class="text-primary min-h-11 font-semibold" href={href({ q: '' })}
						>{t('site.clearSearch')}</a
					>
				{/if}
			</EmptyState>
		</div>
	{:else}
		<ol class="flex flex-col gap-1.5 {Table ? 'md:hidden' : ''}" data-testid="standings-cards">
			{#each view as row (row.userId)}
				<li>
					<StandingRow
						{row}
						rank={row.rank}
						me={row.me}
						delta={row.delta}
						bestRanks={row.bestRanks}
					/>
				</li>
			{/each}
		</ol>
		{#if Table}
			<div class="hidden md:block">
				<Table rows={view} caption={t('site.standings.caption')} />
			</div>
		{/if}
		{#if view.some((row) => row.provisional)}
			<p class="text-text-muted mt-3 text-sm">* {t('site.provisionalNote')}</p>
		{/if}
		<Pager
			page={model.paging.page}
			{pages}
			href={(next) => `${base}${standingsSearch({ ...query, page: next })}`}
		/>
	{/if}
</div>
