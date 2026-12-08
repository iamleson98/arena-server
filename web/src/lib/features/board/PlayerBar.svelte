<script lang="ts">
	import type { ClockSnapshot, ServerClock, Side } from '#lib/arena-client/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import Clock from './Clock.svelte';

	let {
		side,
		name,
		rating,
		online,
		clock,
		serverClock,
		active
	}: {
		side: Side;
		name: string | null;
		rating: number | null;
		/** Presence; undefined hides the dot (replay). */
		online?: boolean;
		clock: ClockSnapshot | null;
		serverClock: ServerClock | null;
		/** This side is to move. */
		active: boolean;
	} = $props();

	const { t } = useI18n();
	const shown = $derived(name ?? t(side === 'w' ? 'play.colour.w' : 'play.colour.b'));
</script>

<div
	class="flex min-h-12 items-center gap-2 rounded-lg px-2 py-1.5"
	class:bg-surface-2={active}
	data-side={side}
>
	<span
		class="size-3 shrink-0 rounded-full border border-current"
		class:piece-w={side === 'w'}
		class:piece-b={side === 'b'}
		aria-hidden="true"
	></span>
	<span class="min-w-0 truncate font-semibold">{shown}</span>
	{#if rating !== null}
		<span class="text-text-muted text-sm tabular-nums">{Math.round(rating)}</span>
	{/if}
	{#if online !== undefined}
		<span
			class="size-2 shrink-0 rounded-full"
			class:bg-success={online}
			class:bg-text-muted={!online}
			role="img"
			aria-label={t(online ? 'play.game.online' : 'play.game.away')}
			title={t(online ? 'play.game.online' : 'play.game.away')}
		></span>
	{/if}
	<span class="ml-auto">
		<Clock {clock} {side} {serverClock} label={t('play.game.clockOf', { name: shown })} />
	</span>
</div>

<style>
	.piece-w {
		background: #f8f6f1;
		color: #1e1e1e;
	}
	.piece-b {
		background: #1e1e1e;
		color: #f8f6f1;
	}
</style>
