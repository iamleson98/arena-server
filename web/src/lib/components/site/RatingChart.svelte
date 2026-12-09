<script lang="ts">
	import { formatDate } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';

	// A rating history as an inline SVG line: time on x, rating on y, the range written on the axis.
	let { points }: { points: readonly { endMs: number; rating: number }[] } = $props();
	const { t, locale } = useI18n();

	const W = 600;
	const H = 160;
	const PAD = 8;
	const low = $derived(Math.min(...points.map((p) => p.rating)));
	const high = $derived(Math.max(...points.map((p) => p.rating)));
	const first = $derived(points[0]!);
	const last = $derived(points.at(-1)!);
	const x = (ms: number) =>
		last.endMs === first.endMs
			? W / 2
			: PAD + ((ms - first.endMs) / (last.endMs - first.endMs)) * (W - 2 * PAD);
	const y = (rating: number) =>
		high === low ? H / 2 : PAD + (1 - (rating - low) / (high - low)) * (H - 2 * PAD);
	const line = $derived(
		points.map((p) => `${x(p.endMs).toFixed(1)},${y(p.rating).toFixed(1)}`).join(' ')
	);
	const label = $derived(
		t('site.player.chartLabel', {
			from: first.rating,
			to: last.rating,
			low,
			high,
			n: points.length
		})
	);
</script>

<figure class="grid gap-1" data-testid="rating-chart">
	<div class="flex justify-between text-xs tabular-nums">
		<span class="text-text-muted">{high}</span>
		<span class="text-text font-semibold">{last.rating}</span>
	</div>
	<svg
		viewBox="0 0 {W} {H}"
		class="text-primary h-40 w-full"
		preserveAspectRatio="none"
		role="img"
		aria-label={label}
	>
		<line x1="0" y1={H - 1} x2={W} y2={H - 1} stroke="var(--border)" stroke-width="1" />
		{#if points.length === 1}
			<circle cx={x(first.endMs)} cy={y(first.rating)} r="4" fill="currentColor" />
		{:else}
			<polyline
				points={line}
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linejoin="round"
				vector-effect="non-scaling-stroke"
			/>
		{/if}
	</svg>
	<figcaption class="text-text-muted flex justify-between text-xs tabular-nums">
		<span>{low} · {formatDate(first.endMs, locale)}</span>
		<span>{formatDate(last.endMs, locale)}</span>
	</figcaption>
</figure>
