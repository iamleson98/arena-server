<script lang="ts">
	import { onMount } from 'svelte';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import TimerIcon from '@lucide/svelte/icons/timer';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { formatWhen } from '#lib/features/format.js';
	import { useSeasonStatus } from '#lib/features/season-status.svelte.js';
	import { compactUnits } from '#lib/features/time.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { TournamentCard } from '#lib/server/portal/types.js';
	import FormatChips from './FormatChips.svelte';

	let { card, serverNow }: { card: TournamentCard; serverNow: number } = $props();
	const { t, locale, localized } = useI18n();
	const status = useSeasonStatus();
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});
	const now = $derived(mounted && status ? status.now() : serverNow);
	const running = $derived(card.phase === 'running');
	const big = $derived(
		running
			? t('site.live')
			: compactUnits(card.startsAt - now)
					.map((x) => t(`site.short.${x.unit}`, { n: x.n }))
					.join(' ')
	);
</script>

<div data-testid="next-tournament">
	<p class="text-text-muted text-xs font-semibold tracking-[0.04em] uppercase">
		{running ? t('site.next.running') : t('site.next.startsIn')}
	</p>
	<h3 class="text-text mt-1 text-lg leading-6 font-bold">
		<a href={localized(`/tournaments/${card.id}`)} class="hover:text-primary rounded-md"
			>{card.name}</a
		>
	</h3>
	<div class="my-2.5"><FormatChips {card} /></div>
	<p
		class="my-3.5 flex items-center gap-2.5 text-4xl leading-10 font-extrabold tracking-tight tabular-nums"
	>
		<TimerIcon class="size-7 flex-none" style="color: var(--accent-text)" aria-hidden="true" />
		{big}
	</p>
	<p class="text-text-muted mb-3.5 text-sm">
		<time datetime={new Date(card.startsAt).toISOString()}
			>{formatWhen(card.startsAt, locale)}</time
		>
	</p>
	<SuiButton
		href={card.lichessUrl}
		target="_blank"
		rel="noopener noreferrer"
		endIcon={ExternalLinkIcon}
		fullWidth
		class="min-h-11"
	>
		{t('site.enterLichess')}
	</SuiButton>
</div>
