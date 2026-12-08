<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { useSeasonStatus, ZERO_POLL_MS } from '#lib/features/season-status.svelte.js';
	import { formatWhen } from '#lib/features/format.js';
	import { splitDuration, tileText } from '#lib/features/time.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { CountdownLabel } from '#lib/server/portal/types.js';

	let {
		target,
		serverNow,
		label
	}: { target: number | null; serverNow: number; label: CountdownLabel } = $props();

	const { t, locale } = useI18n();
	const status = useSeasonStatus();

	// The first paint (and the hydration pass) uses the server's `serverNow`; after mount the
	// monotonic clock anchored by /api/season/status takes over.
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});

	const left = $derived(
		target === null ? null : target - (mounted && status ? status.now() : serverNow)
	);
	const done = $derived(left !== null && left <= 0);
	const parts = $derived(splitDuration(left ?? 0));
	const tiles = $derived(tileText(parts));
	const units = [
		'site.unit.days',
		'site.unit.hours',
		'site.unit.minutes',
		'site.unit.seconds'
	] as const;

	// Once a minute is plenty for a screen reader; the tiles themselves are aria-hidden.
	let spoken = $state('');
	let spokenMinute = -1;
	$effect(() => {
		if (left === null) return;
		const minute = Math.floor(left / 60_000);
		if (minute === spokenMinute) return;
		spokenMinute = minute;
		spoken = t('site.countdown.spoken', { d: parts.days, h: parts.hours, m: parts.minutes });
	});

	// At zero keep asking the server every few seconds until the status moves on.
	$effect(() => {
		if (!mounted || !done || !status) return;
		const timer = setInterval(() => void status.refresh(), ZERO_POLL_MS);
		return () => clearInterval(timer);
	});

	const caption = $derived(
		done || label === 'closing' ? t('site.countdown.closing') : t(`site.countdown.${label}`)
	);
</script>

<p
	class="mb-2.5 flex items-center gap-2.5 text-sm font-semibold text-white/90"
	data-testid="countdown-caption"
>
	{#if label === 'ends_in' && !done}
		<span class="s-live-badge">{t('site.live')}</span>
	{/if}
	<span>{caption}</span>
</p>

{#if left !== null && label !== 'closing'}
	<div
		class="grid grid-cols-4 gap-2 md:max-w-[35rem] md:gap-3"
		aria-hidden="true"
		data-testid="countdown-tiles"
	>
		{#each tiles as value, i (i)}
			<div class="s-tile">
				{#key value}
					<span class="n" class:flip={untrack(() => mounted && (status?.tick ?? 0) > 0)}
						>{value}</span
					>
				{/key}
				<small>{t(units[i]!)}</small>
			</div>
		{/each}
	</div>
	<p class="sr-only" aria-live="off" data-testid="countdown-spoken">{spoken}</p>
	{#if target !== null}
		<p class="mt-2 text-[13px] text-white/80">
			<time datetime={new Date(target).toISOString()}>{formatWhen(target, locale)}</time>
		</p>
	{/if}
{/if}
