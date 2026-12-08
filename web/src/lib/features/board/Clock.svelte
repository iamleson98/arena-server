<script lang="ts">
	// One side's clock: the snapshot counts down from its server `ts` on the server time the
	// socket keeps (`hello.ts`/`n.ts` plus `performance.now()`), never the device clock.
	import {
		formatClock,
		msUntilNextDigit,
		remainingMs,
		type ClockSnapshot,
		type ServerClock,
		type Side
	} from '#lib/arena-client/index.js';

	let {
		clock,
		side,
		serverClock,
		label
	}: {
		clock: ClockSnapshot | null;
		side: Side;
		serverClock: ServerClock | null;
		label: string;
	} = $props();

	const LOW_MS = 20_000;

	let now = $state<number | null>(null);

	// A running clock re-renders only when its displayed digits change: once a second, every tenth
	// under 10 s.
	$effect(() => {
		const started = serverClock?.now() ?? null;
		now = started;
		if (!serverClock || !clock || clock.run !== side) return;
		const snapshot = clock;
		const next = (at: number | null) => msUntilNextDigit(remainingMs(snapshot, side, at));
		let timer: ReturnType<typeof setTimeout>;
		const tick = () => {
			const at = serverClock.now();
			now = at;
			timer = setTimeout(tick, next(at));
		};
		timer = setTimeout(tick, next(started));
		return () => clearTimeout(timer);
	});

	const ms = $derived(clock ? remainingMs(clock, side, now) : null);
	const running = $derived(clock?.run === side);
</script>

{#if ms !== null}
	<span
		class="rounded-md px-2 py-1 font-mono text-lg tabular-nums md:text-xl"
		class:bg-surface-2={!running}
		class:text-text-muted={!running}
		class:running
		class:low={ms < LOW_MS}
		role="timer"
		aria-label={label}>{formatClock(ms)}</span
	>
{/if}

<style>
	.running {
		background: var(--text);
		color: var(--bg);
	}
	.running.low {
		background: var(--danger);
		color: #fff;
	}
</style>
