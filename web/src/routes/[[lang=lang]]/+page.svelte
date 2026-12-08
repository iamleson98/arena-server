<script lang="ts">
	import { page } from '$app/state';
	import Card from '#lib/components/site/Card.svelte';
	import ChampionsBlock from '#lib/components/site/ChampionsBlock.svelte';
	import HowItWorks from '#lib/components/site/HowItWorks.svelte';
	import LiveStandings from '#lib/components/site/LiveStandings.svelte';
	import NextTournament from '#lib/components/site/NextTournament.svelte';
	import Podium from '#lib/components/site/Podium.svelte';
	import SeasonHero from '#lib/components/site/SeasonHero.svelte';
	import SectionHeader from '#lib/components/site/SectionHeader.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import SponsorBlock from '#lib/components/site/SponsorBlock.svelte';
	import StickyCta from '#lib/components/site/StickyCta.svelte';
	import TournamentCard from '#lib/components/site/TournamentCard.svelte';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useDataAge } from '#lib/features/season-status.svelte.js';
	import { breadcrumbs, seasonEvent } from '#lib/features/seo.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const home = $derived(data.home);
	const { t, locale, localized } = useI18n();
	const me = useMe();

	const season = $derived(data.shell.banner.season);
	const next = $derived(home.nextTournaments[0] ?? null);
	const upcoming = $derived(home.nextTournaments.slice(1));
	const hasSponsors = $derived(Object.values(home.sponsors).some((list) => list.length > 0));
	const liveAt = $derived(home.data.liveComputedAt ?? home.data.standingsComputedAt);
	const age = useDataAge(() => liveAt);
	const joined = $derived(me?.participation === 'active');
	const jsonLd = $derived([
		...(season
			? [
					seasonEvent({
						origin: page.url.origin,
						locale,
						name: `${t('app.name')} · ${season.name}`,
						description: t('site.home.description'),
						startsAt: season.startsAt,
						endsAt: season.endsAt,
						organizer: t('app.name')
					})
				]
			: []),
		breadcrumbs(page.url.origin, locale, [{ name: t('nav.home'), path: '/' }])
	]);
</script>

<Seo title={t('app.name')} description={t('site.home.description')} path="/" {jsonLd} />

<div class="s-view mx-auto max-w-[70rem] px-(--gutter) pt-4 md:pt-6" data-testid="home">
	<div
		class="grid grid-cols-1 gap-7 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] lg:gap-x-6 lg:gap-y-8"
	>
		<div class="lg:col-span-2">
			<SeasonHero banner={data.shell.banner} {next} />
		</div>

		<Card labelledby="home-podium" class="lg:col-start-1">
			<SectionHeader id="home-podium" title={t('site.podium.title')}>
				{#if home.podiumPreview.provisional && home.podiumPreview.places.length > 0}
					<span
						class="inline-flex min-h-[1.375rem] items-center rounded-full border px-2 text-[11px] font-bold tracking-wide uppercase"
						style="color: var(--warn-t); border-color: var(--warn)"
						>{t('site.provisional')}</span
					>
				{/if}
			</SectionHeader>
			{#if home.podiumPreview.places.length === 0}
				<p class="text-text-muted py-4 text-center">{t('site.podium.empty')}</p>
			{:else}
				<Podium preview={home.podiumPreview} />
			{/if}
		</Card>

		<Card labelledby="home-live" class="lg:col-start-1 lg:row-start-3">
			<SectionHeader id="home-live" title={t('site.live.title')}>
				<a
					href={localized('/standings')}
					class="text-primary inline-flex min-h-11 items-center text-sm font-semibold whitespace-nowrap"
					>{t('site.viewAll')} ›</a
				>
			</SectionHeader>
			<LiveStandings initial={home.topRows} ageMs={age.ms} stale={home.data.stale} />
		</Card>

		<Card
			labelledby="home-next"
			class="lg:col-start-2 lg:row-start-2 lg:row-span-2 lg:self-start"
		>
			<h2 id="home-next" class="sr-only">{t('site.next.title')}</h2>
			{#if next}
				<NextTournament card={next} serverNow={home.serverNow} />
			{:else}
				<p class="text-text-muted py-4 text-center">{t('site.tournaments.none')}</p>
			{/if}
		</Card>

		<section aria-labelledby="home-up" class="lg:col-start-1">
			<SectionHeader id="home-up" title={t('site.upcoming.title')}>
				<a
					href={localized('/tournaments')}
					class="text-primary inline-flex min-h-11 items-center text-sm font-semibold whitespace-nowrap"
					>{t('site.viewAll')} ›</a
				>
			</SectionHeader>
			{#if upcoming.length === 0}
				<p class="text-text-muted py-4">{t('site.tournaments.none')}</p>
			{:else}
				<div class="s-snap">
					{#each upcoming as card (card.id)}
						<TournamentCard {card} serverNow={home.serverNow} />
					{/each}
				</div>
			{/if}
		</section>

		<Card labelledby="home-how" class="lg:col-start-2 lg:self-start">
			<SectionHeader id="home-how" title={t('site.how.title')} />
			<HowItWorks />
		</Card>

		{#if hasSponsors}
			<section aria-labelledby="home-spon" class="lg:col-span-2">
				<SectionHeader id="home-spon" title={t('site.sponsors.title')}>
					<span
						class="text-text-muted inline-flex min-h-[1.375rem] items-center rounded-full border px-2 text-[11px] font-bold tracking-wide uppercase"
						>{t('site.sponsored')}</span
					>
				</SectionHeader>
				<SponsorBlock sponsors={home.sponsors} />
			</section>
		{/if}

		<Card labelledby="home-champs" class="lg:col-span-2">
			<SectionHeader id="home-champs" title={t('site.champions.title')} />
			<ChampionsBlock seasons={home.champions} />
		</Card>
	</div>
</div>

{#if season && season.status !== 'final'}
	<StickyCta
		targetId="hero-cta"
		href={joined && next ? next.lichessUrl : localized('/join')}
		label={joined ? t('site.playOnLichess') : t('site.join')}
	/>
{/if}
