<script lang="ts">
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { SeasonBanner, TournamentCard } from '#lib/server/portal/types.js';
	import CountdownTiles from './CountdownTiles.svelte';
	import SeasonProgress from './SeasonProgress.svelte';

	let {
		banner,
		next,
		ctaId = 'hero-cta'
	}: { banner: SeasonBanner; next: TournamentCard | null; ctaId?: string } = $props();
	const { t, localized } = useI18n();
	const me = useMe();

	const season = $derived(banner.season);
	const ctaBase =
		'inline-flex min-h-11 min-w-0 flex-[1_1_10rem] items-center justify-center rounded-xl px-[1.125rem] font-semibold no-underline md:flex-none md:min-w-[12.5rem]';
	const joined = $derived(me?.participation === 'active');
	const live = $derived(season?.status === 'live');
</script>

<section
	class="s-hero md:grid md:grid-cols-[minmax(0,1fr)_18.75rem] md:gap-x-10"
	aria-labelledby="hero-title"
>
	<div>
		<p
			class="flex items-center gap-2.5 text-xs leading-4 font-semibold tracking-[0.06em] text-white/90 uppercase"
		>
			{#if live}<span class="s-dot"></span>{/if}
			<span>
				{season
					? `${season.name} · ${t(`site.status.${season.status}`)}`
					: t('site.status.none')}
			</span>
		</p>
		<h1 id="hero-title" class="mt-3.5 mb-4.5 md:mt-4 md:mb-6">
			{t('site.hero.title.a')} <em>{t('site.hero.title.b')}</em>
		</h1>

		{#if banner.countdown}
			<CountdownTiles
				target={banner.countdown.target}
				serverNow={banner.serverNow}
				label={banner.countdown.label}
			/>
		{:else if !season}
			<p class="text-white/90">{t('site.hero.noSeason')}</p>
		{/if}

		{#if season && season.status !== 'scheduled'}
			<SeasonProgress progress={banner.progress} />
		{/if}

		<div class="mt-5 flex flex-wrap gap-2.5">
			{#if joined && next}
				<a
					id={ctaId}
					href={next.lichessUrl}
					target="_blank"
					rel="noopener noreferrer"
					class="{ctaBase} bg-white text-[#1e1b4b] hover:bg-[#eef2ff]"
					>{t('site.playOnLichess')}</a
				>
			{:else if season && season.status !== 'final' && !joined}
				<a
					id={ctaId}
					href={localized('/join')}
					class="{ctaBase} bg-white text-[#1e1b4b] hover:bg-[#eef2ff]">{t('site.join')}</a
				>
			{/if}
			<a
				href={localized('/rules')}
				class="{ctaBase} border border-white/70 bg-black/15 text-white hover:bg-black/25"
				>{t('site.rules')}</a
			>
		</div>
	</div>

	<aside
		class="mt-6 hidden flex-col justify-center gap-3 rounded-[1.375rem] border border-white/20 bg-white/10 p-[1.375rem] md:mt-0 md:flex md:self-center"
		aria-labelledby="hero-prizes"
	>
		<h2 id="hero-prizes" class="text-lg leading-6 font-bold text-white">
			{t('site.prizes.title')}
		</h2>
		<p class="text-sm text-white/85">{t('site.prizes.sub')}</p>
		<ol class="flex flex-col gap-2 text-sm font-semibold">
			{#each [1, 2, 3] as place (place)}
				<li class="flex items-center gap-2.5">
					<span class="s-medal" data-rank={place} aria-hidden="true">{place}</span>
					{t(`site.prizes.p${place as 1 | 2 | 3}`)}
				</li>
			{/each}
		</ol>
	</aside>
</section>
