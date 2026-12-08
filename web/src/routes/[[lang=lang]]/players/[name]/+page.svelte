<script lang="ts">
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import TrophyIcon from '@lucide/svelte/icons/trophy';
	import { page } from '$app/state';
	import Card from '#lib/components/site/Card.svelte';
	import DataAge from '#lib/components/site/DataAge.svelte';
	import PlayerAvatar from '#lib/components/site/PlayerAvatar.svelte';
	import RankMedal from '#lib/components/site/RankMedal.svelte';
	import SectionHeader from '#lib/components/site/SectionHeader.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import TitleChip from '#lib/components/site/TitleChip.svelte';
	import { PERF_KEYS, formatDate, formatPoints } from '#lib/features/format.js';
	import { breadcrumbs } from '#lib/features/seo.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const player = $derived(data.player);
	const season = $derived(player.season);
	const { t, locale, localized } = useI18n();

	const reasons = {
		beyond_best_n: 'site.reason.beyond_best_n',
		weekly_cap: 'site.reason.weekly_cap',
		not_active: 'site.reason.not_active'
	} as const;
	const reasonOf = (reason: string | null) =>
		t(
			reason && reason in reasons
				? reasons[reason as keyof typeof reasons]
				: 'site.reason.other'
		);
	const ageMs = $derived(
		season?.computedAt == null ? null : Math.max(0, player.serverNow - season.computedAt)
	);
	const jsonLd = $derived([
		breadcrumbs(page.url.origin, data.lang, [
			{ name: t('nav.home'), path: '/' },
			{ name: t('nav.standings'), path: '/standings' },
			{ name: player.username, path: `/players/${player.userId}` }
		])
	]);
</script>

<Seo
	title={player.username}
	description={t('site.player.description', { name: player.username })}
	path={`/players/${player.userId}`}
	{jsonLd}
/>

<div class="s-view mx-auto max-w-[70rem] px-(--gutter) pt-4 md:pt-6" data-testid="player">
	<div class="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] md:gap-6">
		<div class="grid content-start gap-4">
			<Card labelledby="p-name">
				<div class="flex flex-col items-center gap-2.5 text-center">
					<PlayerAvatar userId={player.userId} username={player.username} size={88} />
					<h1
						id="p-name"
						class="text-text flex flex-wrap items-center justify-center gap-2 break-all"
					>
						{player.username}
						<TitleChip title={player.title} />
					</h1>
					{#if season?.band}<span class="text-text-muted text-sm"
							>{t('site.player.band', { band: season.band })}</span
						>{/if}
					{#if player.ratings.length > 0}
						<ul class="grid w-full grid-cols-3 gap-2" data-testid="ratings">
							{#each player.ratings.slice(0, 3) as r (r.perf)}
								<li
									class="bg-surface-2 border-border rounded-[0.875rem] border px-1 py-2.5"
								>
									<span class="text-text-muted block text-xs font-semibold">
										{PERF_KEYS[r.perf] ? t(PERF_KEYS[r.perf]!) : r.perf}
									</span>
									<b class="text-xl font-bold tabular-nums">{r.rating}</b>
								</li>
							{/each}
						</ul>
					{/if}
					<a
						href={player.lichessUrl}
						target="_blank"
						rel="noopener noreferrer"
						class="text-primary inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold"
					>
						{t('site.player.lichess')}
						<ExternalLinkIcon class="size-4" aria-hidden="true" />
					</a>
				</div>
			</Card>

			{#if season}
				<Card labelledby="p-rank">
					<h2 id="p-rank" class="text-base leading-6">
						{t('site.player.seasonRank', { season: season.seasonName })}
					</h2>
					<div class="mt-2 flex items-center justify-between gap-3">
						<span
							class="text-5xl leading-[3.25rem] font-extrabold tracking-tight tabular-nums"
							data-testid="season-rank"
						>
							{season.rank === null ? '–' : `#${season.rank}`}
						</span>
						<span class="text-right">
							<b class="block text-xl tabular-nums"
								>{formatPoints(season.points, locale)}</b
							>
							<span class="text-text-muted text-sm">{t('site.pts')}</span>
						</span>
					</div>
					<div class="mt-2"><DataAge {ageMs} /></div>
				</Card>
			{/if}
		</div>

		<div class="grid content-start gap-4">
			{#if season}
				<Card labelledby="p-results">
					<SectionHeader id="p-results" title={t('site.player.results')} />
					<p class="text-text-muted -mt-2 mb-2 text-sm">{t('site.player.resultsNote')}</p>
					{#if season.results.length === 0}
						<p class="text-text-muted py-4 text-center">{t('site.player.noResults')}</p>
					{:else}
						<ol class="divide-border divide-y" data-testid="timeline">
							{#each season.results as r (r.tournamentId)}
								<li
									class="flex min-h-[3.75rem] items-center gap-3 py-2.5"
									class:opacity-70={!r.counted}
								>
									<span
										class="text-text-muted w-11 flex-none text-center text-[13px] font-bold"
									>
										{r.rank === null ? '–' : `#${r.rank}`}
									</span>
									<span class="min-w-0 flex-1">
										<a
											href={localized(`/tournaments/${r.tournamentId}`)}
											class="text-text block truncate font-semibold hover:underline"
											>{r.name}</a
										>
										<small class="text-text-muted text-[13px]">
											{formatDate(r.startsAt, locale)}
											{#if r.rank !== null}
												· {t('site.player.outOf', {
													rank: r.rank,
													field: r.field
												})}{/if}
										</small>
									</span>
									<span class="flex flex-col items-end gap-1">
										<b class="text-[17px] tabular-nums"
											>{formatPoints(r.points, locale)}</b
										>
										{#if r.counted}
											<span
												class="text-xs font-semibold"
												style="color: var(--ok-t)"
												>✓ {t('site.player.counted')}</span
											>
										{:else}
											<span class="text-text-muted text-xs"
												>{t('site.player.notCounted')} · {reasonOf(
													r.notCountedReason
												)}</span
											>
										{/if}
									</span>
								</li>
							{/each}
						</ol>
					{/if}
				</Card>
			{/if}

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
	</div>
</div>
