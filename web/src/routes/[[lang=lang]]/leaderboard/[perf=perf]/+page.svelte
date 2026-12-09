<script lang="ts">
	import { navigating, page } from '$app/state';
	import Card from '#lib/components/site/Card.svelte';
	import DataAge from '#lib/components/site/DataAge.svelte';
	import EmptyState from '#lib/components/site/EmptyState.svelte';
	import ListSkeleton from '#lib/components/site/ListSkeleton.svelte';
	import MirrorStale from '#lib/components/site/MirrorStale.svelte';
	import Segmented from '#lib/components/site/Segmented.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import * as Table from '#lib/components/ui/table/index.js';
	import { PERF_SLUGS } from '#lib/features/ratings/perfs.js';
	import { breadcrumbs } from '#lib/features/seo.js';
	import { useDataAge } from '#lib/features/season-status.svelte.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';

	let { data } = $props();
	const board = $derived(data.board);
	const { t, localized } = useI18n();

	const perfLabel = (perf: string) => t(`play.perf.${perf}` as TranslationKey);
	const title = $derived(t('site.leaderboard.title', { perf: perfLabel(board.perf) }));
	const path = $derived(`/leaderboard/${board.perf}`);
	// another perf's board is loading
	const pending = $derived(
		navigating.to?.route.id === page.route.id &&
			navigating.to.url.pathname !== page.url.pathname
	);
	const age = useDataAge(() => board.meta?.updatedMs ?? null);
	const jsonLd = $derived([
		breadcrumbs(page.url.origin, data.lang, [
			{ name: t('nav.home'), path: '/' },
			{ name: title, path }
		])
	]);
</script>

<Seo
	{title}
	description={t('site.leaderboard.description', { perf: perfLabel(board.perf) })}
	{path}
	{jsonLd}
/>

<div
	class="s-view mx-auto grid max-w-[70rem] grid-cols-[minmax(0,1fr)] gap-4 px-(--gutter) pt-4 md:pt-6"
	data-testid="leaderboard"
>
	<div class="flex flex-wrap items-end justify-between gap-3">
		<h1 class="text-text">{title}</h1>
		<DataAge ageMs={age.ms} stale={board.mirror.stale} />
	</div>
	<MirrorStale mirror={board.mirror} />
	<Segmented
		label={t('site.leaderboard.perfs')}
		active={board.perf}
		items={PERF_SLUGS.map((perf) => ({
			key: perf,
			label: perfLabel(perf),
			href: localized(`/leaderboard/${perf}`)
		}))}
	/>

	<Card labelledby="lb-rows">
		<h2 id="lb-rows" class="sr-only">{title}</h2>
		{#if pending}
			<ListSkeleton rows={8} height="h-11" />
		{:else if board.rows.length === 0}
			<EmptyState
				message={board.meta
					? t('site.leaderboard.emptyRule', {
							games: board.meta.minGames,
							days: board.meta.activeDays
						})
					: t('site.leaderboard.empty')}
			/>
		{:else}
			<Table.Root data-testid="leaderboard-table">
				<Table.Header>
					<Table.Row>
						<Table.Head class="w-14 text-right">{t('site.leaderboard.rank')}</Table.Head
						>
						<Table.Head>{t('site.leaderboard.player')}</Table.Head>
						<Table.Head class="text-right">{t('site.leaderboard.rating')}</Table.Head>
						<Table.Head class="hidden text-right sm:table-cell"
							>{t('site.leaderboard.games')}</Table.Head
						>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each board.rows as row (row.rank)}
						<Table.Row data-testid="leaderboard-row">
							<Table.Cell class="text-right font-bold tabular-nums"
								>{row.rank}</Table.Cell
							>
							<Table.Cell class="max-w-0 truncate">
								<a
									href={localized(`/players/${encodeURIComponent(row.name)}`)}
									class="text-text font-semibold hover:underline">{row.name}</a
								>
							</Table.Cell>
							<Table.Cell class="text-right tabular-nums">{row.rating}</Table.Cell>
							<Table.Cell
								class="text-text-muted hidden text-right tabular-nums sm:table-cell"
								>{row.games}</Table.Cell
							>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}
	</Card>
</div>
