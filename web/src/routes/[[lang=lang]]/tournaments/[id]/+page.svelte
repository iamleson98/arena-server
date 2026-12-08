<script lang="ts">
	import CalendarIcon from '@lucide/svelte/icons/calendar-clock';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { SuiButton } from '#lib/sui/button/index.js';
	import Card from '#lib/components/site/Card.svelte';
	import DataAge from '#lib/components/site/DataAge.svelte';
	import EmptyState from '#lib/components/site/EmptyState.svelte';
	import FormatChips from '#lib/components/site/FormatChips.svelte';
	import Pager from '#lib/components/site/Pager.svelte';
	import PlayerAvatar from '#lib/components/site/PlayerAvatar.svelte';
	import RankMedal from '#lib/components/site/RankMedal.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import TitleChip from '#lib/components/site/TitleChip.svelte';
	import { formatPoints, formatWhen } from '#lib/features/format.js';
	import { breadcrumbs } from '#lib/features/seo.js';
	import { pageCount } from '#lib/features/standings/query.js';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { TranslationKey } from '#lib/i18n/index.js';

	let { data } = $props();
	const model = $derived(data.model);
	const tour = $derived(model.tournament);
	const { t, locale, localized } = useI18n();
	const me = useMe();

	const running = $derived(tour.phase === 'running');
	const ageMs = $derived(
		model.resultsFetchedAt === null
			? null
			: Math.max(0, model.serverNow - model.resultsFetchedAt)
	);
	const pages = $derived(pageCount(model.paging.total, model.paging.pageSize));

	// A running tournament refreshes its table from the mirror every 30 s while the tab is visible.
	$effect(() => {
		if (!running) return;
		const timer = setInterval(() => {
			if (!document.hidden) void invalidateAll();
		}, 30_000);
		return () => clearInterval(timer);
	});

	const CONDITIONS: Record<string, TranslationKey> = {
		team_member: 'site.cond.team_member',
		allow_list: 'site.cond.allow_list',
		min_account_age_days: 'site.cond.min_account_age_days',
		min_rated_games: 'site.cond.min_rated_games',
		min_rating: 'site.cond.min_rating',
		max_rating: 'site.cond.max_rating',
		titled_only: 'site.cond.titled_only'
	};
	const reasonKey = (reason: string | null): TranslationKey =>
		reason === 'beyond_best_n'
			? 'site.reason.beyond_best_n'
			: reason === 'weekly_cap'
				? 'site.reason.weekly_cap'
				: reason === 'not_active'
					? 'site.reason.not_active'
					: 'site.reason.other';
	const jsonLd = $derived([
		breadcrumbs(page.url.origin, data.lang, [
			{ name: t('nav.home'), path: '/' },
			{ name: t('nav.tournaments'), path: '/tournaments' },
			{ name: tour.name, path: `/tournaments/${tour.id}` }
		])
	]);
</script>

<Seo
	title={tour.name}
	description={t('site.tournament.description', { name: tour.name })}
	path={`/tournaments/${tour.id}`}
	{jsonLd}
/>

<div class="s-view mx-auto max-w-[70rem] px-(--gutter) pt-4 md:pt-6" data-testid="tournament">
	<a
		href={localized('/tournaments')}
		class="text-primary mb-2 inline-flex min-h-11 items-center text-sm font-semibold"
		>‹ {t('nav.tournaments')}</a
	>

	<Card labelledby="t-title">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div class="min-w-0">
				<h1 id="t-title" class="text-text">{tour.name}</h1>
				<div class="my-3"><FormatChips card={tour} /></div>
				<p class="text-text-muted flex flex-wrap gap-x-4 gap-y-1.5 text-sm">
					<span class="inline-flex items-center gap-1.5">
						<CalendarIcon class="size-4" aria-hidden="true" />
						<time datetime={new Date(tour.startsAt).toISOString()}
							>{formatWhen(tour.startsAt, locale)}</time
						>
					</span>
					<span class="font-semibold">{t(`site.phase.${tour.phase}`)}</span>
					{#if !tour.scores}<span>{t('site.notScored')}</span>{/if}
				</p>
			</div>
			{#if tour.phase === 'upcoming' || running}
				<SuiButton
					href={tour.lichessUrl}
					target="_blank"
					rel="noopener noreferrer"
					endIcon={ExternalLinkIcon}
					class="min-h-11"
				>
					{t('site.playOnLichess')}
				</SuiButton>
			{:else}
				<SuiButton
					href={tour.lichessUrl}
					target="_blank"
					rel="noopener noreferrer"
					variant="outline"
					endIcon={ExternalLinkIcon}
					class="min-h-11"
				>
					{t('site.viewOnLichess')}
				</SuiButton>
			{/if}
		</div>

		{#if tour.conditions.length > 0}
			<div class="border-border mt-4 border-t pt-4">
				<h2 class="mb-2 text-base leading-6">{t('site.conditions')}</h2>
				<ul class="text-text-muted flex flex-col gap-1.5 text-sm" data-testid="conditions">
					{#each tour.conditions as c (c.key)}
						<li>• {t(CONDITIONS[c.key] ?? 'site.cond.other', { n: c.value ?? 0 })}</li>
					{/each}
				</ul>
			</div>
		{/if}
	</Card>

	<section class="mt-6" aria-labelledby="t-results">
		<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
			<h2 id="t-results" class="text-text">
				{running ? t('site.results.live') : t('site.results.title')}
			</h2>
			<DataAge {ageMs} live={running} />
		</div>
		{#if !model.final && !running && model.results.length > 0}
			<p class="text-text-muted mb-2 text-sm">{t('site.results.provisional')}</p>
		{/if}

		{#if model.results.length === 0}
			<div class="bg-surface border-border rounded-(--radius-card) border">
				<EmptyState message={t('site.results.empty')} />
			</div>
		{:else}
			<div class="border-border bg-surface overflow-x-auto rounded-(--radius-card) border">
				<table
					class="w-full border-collapse text-sm sm:text-[15px]"
					data-testid="results-table"
				>
					<caption class="sr-only"
						>{t('site.results.caption', { name: tour.name })}</caption
					>
					<thead>
						<tr
							class="text-text-muted text-left text-xs font-semibold tracking-wide uppercase"
						>
							<th scope="col" class="border-border border-b px-2 py-2.5 sm:px-3.5"
								>{t('site.col.rank')}</th
							>
							<th scope="col" class="border-border border-b px-2 py-2.5 sm:px-3.5"
								>{t('site.col.player')}</th
							>
							<th
								scope="col"
								class="border-border border-b px-2 py-2.5 sm:px-3.5 text-right"
								>{t('site.col.score')}</th
							>
							<th
								scope="col"
								class="border-border border-b px-2 py-2.5 sm:px-3.5 text-right"
								>{t('site.col.earned')}</th
							>
						</tr>
					</thead>
					<tbody>
						{#each model.results as row (row.userId)}
							<tr
								class="border-border hover:bg-surface-2 border-b last:border-b-0"
								style={row.userId === me.user?.lichessId
									? 'background: color-mix(in srgb, var(--primary) 12%, transparent)'
									: undefined}
							>
								<td class="px-2 py-1 sm:px-3.5 sm:py-2"
									><RankMedal rank={row.rank} /></td
								>
								<td class="px-2 py-1 sm:px-3.5 sm:py-2">
									<a
										href={localized(`/players/${row.userId}`)}
										class="flex min-h-11 items-center gap-2.5 rounded-lg"
									>
										<PlayerAvatar
											userId={row.userId}
											username={row.username}
											size={32}
										/>
										<span class="text-text font-semibold">{row.username}</span>
										<TitleChip title={row.title} />
									</a>
								</td>
								<td class="px-2 py-1 sm:px-3.5 sm:py-2 text-right tabular-nums"
									>{formatPoints(row.score, locale)}</td
								>
								<td class="px-2 py-1 sm:px-3.5 sm:py-2 text-right tabular-nums">
									{#if row.points === null}
										<span class="text-text-muted" title={t('site.notScoredYet')}
											>—</span
										>
									{:else}
										<b>{formatPoints(row.points, locale)}</b>
										{#if row.counted === false}
											<span class="text-text-muted block text-xs"
												>{t(reasonKey(row.notCountedReason))}</span
											>
										{/if}
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			<Pager
				page={model.paging.page}
				{pages}
				href={(next) =>
					`${localized(`/tournaments/${tour.id}`)}${next > 1 ? `?page=${next}` : ''}`}
			/>
		{/if}
	</section>
</div>
