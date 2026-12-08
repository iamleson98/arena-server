<script lang="ts">
	import { onMount } from 'svelte';
	import { createServerClock } from '#lib/features/account/clock.svelte.js';
	import {
		formatDateTimeIct,
		formatDateTimeLocal,
		splitDuration
	} from '#lib/features/account/format.js';
	import { useI18n } from '#lib/i18n/index.js';

	// A deadline with a countdown that follows the server clock, stated in Indochina Time (the
	// rules' zone) and in the viewer's own zone. The local time renders after mount: the server
	// does not know the visitor's zone.
	let { at, serverNow }: { at: number; serverNow: number } = $props();

	const { t, locale } = useI18n();
	const clock = createServerClock();
	let mounted = $state(false);

	$effect(() => clock.sync(serverNow));
	onMount(() => {
		mounted = true;
		return clock.run();
	});

	const left = $derived(at - clock.now());
	const parts = $derived(splitDuration(left));
	const local = $derived(mounted ? formatDateTimeLocal(at, locale) : null);
	const unit = (n: number, key: 'd' | 'h' | 'm' | 's'): string =>
		`${n}${t(`account.unit.${key}`)}`;
</script>

<div data-testid="deadline">
	{#if left <= 0}
		<p class="text-text font-semibold">{t('account.appeal.expired')}</p>
	{:else}
		<p class="text-text text-2xl font-extrabold tabular-nums" aria-live="off">
			{unit(parts.days, 'd')}
			{unit(parts.hours, 'h')}
			{unit(parts.minutes, 'm')}
			{unit(parts.seconds, 's')}
		</p>
		<p class="sr-only" role="status">
			{t('account.appeal.remaining', {
				days: parts.days,
				hours: parts.hours,
				minutes: parts.minutes
			})}
		</p>
	{/if}
	<p class="text-text-muted mt-1 text-sm">
		{t('account.appeal.deadline.ict', { time: formatDateTimeIct(at, locale) })}
	</p>
	{#if local}
		<p class="text-text-muted text-sm">
			{t('account.appeal.deadline.local', { time: local.text, zone: local.zone })}
		</p>
	{/if}
</div>
