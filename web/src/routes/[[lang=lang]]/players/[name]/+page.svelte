<script lang="ts">
	import TrophyIcon from '@lucide/svelte/icons/trophy';
	import { navigating, page } from '$app/state';
	import { formatControl } from '#lib/arena-client/index.js';
	import Card from '#lib/components/site/Card.svelte';
	import EmptyState from '#lib/components/site/EmptyState.svelte';
	import ListSkeleton from '#lib/components/site/ListSkeleton.svelte';
	import MirrorStale from '#lib/components/site/MirrorStale.svelte';
	import PlayerAvatar from '#lib/components/site/PlayerAvatar.svelte';
	import RankMedal from '#lib/components/site/RankMedal.svelte';
	import RatingChart from '#lib/components/site/RatingChart.svelte';
	import SectionHeader from '#lib/components/site/SectionHeader.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import { signed } from '#lib/features/board/i18n.js';
	import { formatDate, formatWhen } from '#lib/features/format.js';
	import { breadcrumbs } from '#lib/features/seo.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import type { PerfSlug } from '#lib/server/portal/types.js';

	let { data } = $props();
	const player = $derived(data.player);
	const { t, locale, localized } = useI18n();

	const perfLabel = (perf: PerfSlug | null) =>
		perf ? t(`play.perf.${perf}` as TranslationKey) : t('site.player.otherPerf');
	const path = $derived(`/players/${encodeURIComponent(player.name)}`);
	// a page of older games is loading (the address keeps the cursor)
	const pending = $derived(
		navigating.to !== null && navigating.to.url.pathname === page.url.pathname
	);

	let chosen = $state<string>('');
	const history = $derived(
		player.history.find((h) => h.perf === chosen) ??
			[...player.history].sort((a, b) => b.points.length - a.points.length)[0] ??
			null
	);

	const OUTCOME_TONE = {
		win: 'var(--ok-t)',
		loss: 'var(--danger)',
		draw: 'var(--text-muted)',
		none: 'var(--text-muted)'
	} as const;

	const jsonLd = $derived([
		breadcrumbs(page.url.origin, data.lang, [
			{ name: t('nav.home'), path: '/' },
			{ name: t('nav.leaderboard'), path: '/leaderboard/blitz' },
			{ name: player.name, path }
		])
	]);
</script>

<Seo
	title={player.name}
	description={t('site.player.description', { name: player.name })}
	{path}
	noindex={player.paged}
	{jsonLd}
/>

<div
	class="s-view mx-auto grid max-w-[70rem] grid-cols-[minmax(0,1fr)] gap-4 px-(--gutter) pt-4 md:pt-6"
	data-testid="player"
>
	<MirrorStale mirror={player.mirror} />
	<div
		class="grid grid-cols-[minmax(0,1fr)] gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] md:gap-6"
	>
		<div class="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4">
			<Card labelledby="p-name">
				<div class="flex flex-col items-center gap-2.5 text-center">
					<PlayerAvatar name={player.name} size={88} />
					<h1 id="p-name" class="text-text break-all">{player.name}</h1>
				</div>
			</Card>

			<Card labelledby="p-ratings">
				<SectionHeader id="p-ratings" title={t('site.player.ratings')} />
				{#if player.ratings.length === 0}
					<p class="text-text-muted py-3 text-center">{t('site.player.noRatings')}</p>
				{:else}
					<ul class="divide-border divide-y" data-testid="ratings">
						{#each player.ratings as r (r.perf)}
							<li class="flex min-h-11 items-center justify-between gap-3 py-2">
								<a
									href={localized(`/leaderboard/${r.perf}`)}
									class="text-text font-semibold hover:underline"
									>{perfLabel(r.perf)}</a
								>
								<span class="text-right">
									<b class="text-lg tabular-nums"
										>{r.rating}{#if r.provisional}<abbr
												title={t('site.player.provisional')}
												class="text-text-muted no-underline">?</abbr
											>{/if}</b
									>
									<small class="text-text-muted block text-xs"
										>{t('site.player.games', { n: r.games })}</small
									>
								</span>
							</li>
						{/each}
					</ul>
				{/if}
			</Card>

			<Card labelledby="p-trophies">
				<SectionHeader id="p-trophies" title={t('site.player.trophies')} />
				{#if player.trophies.length === 0}
					<p class="text-text-muted py-3 text-center">{t('site.player.noTrophies')}</p>
				{:else}
					<ul class="flex flex-wrap justify-center gap-5" data-testid="trophies">
						{#each player.trophies as trophy (trophy.seasonId)}
							<li class="flex flex-col items-center gap-1.5 text-center">
								<RankMedal rank={trophy.rank} />
								<TrophyIcon
									class="size-10"
									style="color: var(--accent-text)"
									aria-hidden="true"
								/>
								<span class="text-sm font-semibold">{trophy.seasonName}</span>
								<span class="text-text-muted text-xs"
									>{formatDate(trophy.awardedAt, locale)}</span
								>
							</li>
						{/each}
					</ul>
				{/if}
			</Card>
		</div>

		<div class="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4">
			<Card labelledby="p-history">
				<SectionHeader id="p-history" title={t('site.player.history')} />
				{#if history}
					{#if player.history.length > 1}
						<ToggleGroup.Root
							type="single"
							variant="outline"
							size="sm"
							class="mb-3 flex-wrap"
							aria-label={t('site.player.historyPerf')}
							value={history.perf}
							onValueChange={(value) => (chosen = value || chosen)}
						>
							{#each player.history as h (h.perf)}
								<ToggleGroup.Item value={h.perf}
									>{perfLabel(h.perf)}</ToggleGroup.Item
								>
							{/each}
						</ToggleGroup.Root>
					{/if}
					<RatingChart points={history.points} />
				{:else}
					<p class="text-text-muted py-3 text-center">{t('site.player.noHistory')}</p>
				{/if}
			</Card>

			<Card labelledby="p-games">
				<SectionHeader id="p-games" title={t('site.player.recent')} />
				{#if pending}
					<ListSkeleton rows={6} />
				{:else if player.games.length === 0}
					<EmptyState message={t('site.player.noGames')} />
				{:else}
					<ol class="divide-border divide-y" data-testid="games">
						{#each player.games as g (g.id)}
							<li>
								<a
									href={localized(`/game/${g.id}`)}
									class="hover:bg-surface-2 flex min-h-[3.75rem] items-center gap-3 rounded-lg px-1 py-2"
									data-testid="game-row"
								>
									<span
										class="w-14 flex-none text-center text-[13px] font-bold"
										style="color: {OUTCOME_TONE[g.outcome]}"
										>{t(`site.player.outcome.${g.outcome}`)}</span
									>
									<span class="min-w-0 flex-1">
										<span class="text-text block truncate font-semibold">
											{t('site.player.vs', {
												name: g.opponent ?? t('site.player.goneOpponent')
											})}
										</span>
										<small class="text-text-muted text-[13px]">
											{perfLabel(g.perf)} · {formatControl(g.init, g.inc)} ·
											{t(g.rated ? 'play.game.rated' : 'play.game.casual')} ·
											<time datetime={new Date(g.endMs).toISOString()}
												>{formatWhen(g.endMs, locale)}</time
											>
										</small>
									</span>
									{#if g.ratingAfter !== null}
										<span class="flex flex-col items-end">
											<b class="tabular-nums">{g.ratingAfter}</b>
											{#if g.delta !== null}
												<small class="text-text-muted text-xs tabular-nums"
													>{signed(g.delta)}</small
												>
											{/if}
										</span>
									{/if}
								</a>
							</li>
						{/each}
					</ol>
				{/if}
				{#if player.paged || player.nextBefore}
					<nav
						class="mt-3 flex flex-wrap justify-between gap-2"
						aria-label={t('site.player.pages')}
					>
						{#if player.paged}
							<SuiButton variant="outline" href={localized(path)}
								>{t('site.player.newest')}</SuiButton
							>
						{/if}
						{#if player.nextBefore}
							<SuiButton
								variant="outline"
								class="ml-auto"
								href={localized(`${path}?before=${player.nextBefore}`)}
								data-testid="older-games">{t('site.player.older')}</SuiButton
							>
						{/if}
					</nav>
				{/if}
			</Card>
		</div>
	</div>
</div>
