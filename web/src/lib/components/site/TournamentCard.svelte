<script lang="ts">
	import { onMount } from 'svelte';
	import CalendarIcon from '@lucide/svelte/icons/calendar-clock';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { formatWhen } from '#lib/features/format.js';
	import { useSeasonStatus } from '#lib/features/season-status.svelte.js';
	import { compactUnits } from '#lib/features/time.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { TournamentCard } from '#lib/server/portal/types.js';
	import FormatChips from './FormatChips.svelte';

	let {
		card,
		serverNow,
		headingLevel = 3
	}: { card: TournamentCard; serverNow: number; headingLevel?: 2 | 3 } = $props();
	const { t, locale, localized } = useI18n();
	const status = useSeasonStatus();

	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});
	const now = $derived(mounted && status ? status.now() : serverNow);
	const startsIn = $derived(card.startsAt - now);
	const countdown = $derived(
		card.phase === 'upcoming' && startsIn > 0
			? compactUnits(startsIn)
					.map((x) => t(`site.short.${x.unit}`, { n: x.n }))
					.join(' ')
			: null
	);
	const detail = $derived(localized(`/tournaments/${card.id}`));
</script>

<article
	class="bg-surface border-border flex w-full min-w-0 flex-col rounded-(--radius-card) border p-4 md:p-5"
	style="box-shadow: var(--shadow-card)"
	data-testid="tournament-card"
>
	<div class="flex items-start justify-between gap-2">
		<svelte:element
			this={headingLevel === 2 ? 'h2' : 'h3'}
			class="text-text text-lg leading-6 font-bold"
		>
			<a href={detail} class="hover:text-primary rounded-md">{card.name}</a>
		</svelte:element>
		{#if card.phase === 'running'}
			<span class="s-live-badge flex-none"><span class="s-dot"></span>{t('site.live')}</span>
		{/if}
	</div>
	<div class="my-2.5"><FormatChips {card} /></div>
	<p class="text-text-muted mb-3 flex flex-wrap gap-x-4 gap-y-1.5 text-sm leading-5">
		<span class="inline-flex items-center gap-1.5">
			<CalendarIcon class="size-4" aria-hidden="true" />
			<time datetime={new Date(card.startsAt).toISOString()}
				>{formatWhen(card.startsAt, locale)}</time
			>
		</span>
		{#if countdown}
			<span class="text-text font-semibold">{t('site.startsIn', { time: countdown })}</span>
		{/if}
		{#if !card.scores}
			<span>{t('site.notScored')}</span>
		{/if}
	</p>
	<div class="mt-auto flex flex-wrap gap-2">
		{#if card.phase !== 'finished' && card.phase !== 'cancelled'}
			<SuiButton
				href={card.lichessUrl}
				target="_blank"
				rel="noopener noreferrer"
				endIcon={ExternalLinkIcon}
				class="min-h-11 flex-1"
			>
				{t('site.playOnLichess')}
			</SuiButton>
		{:else}
			<SuiButton href={detail} variant="secondary" class="min-h-11 flex-1">
				{t('site.viewResults')}
			</SuiButton>
		{/if}
	</div>
</article>
