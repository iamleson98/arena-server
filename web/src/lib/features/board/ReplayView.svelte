<script lang="ts" module>
	/** One side of a finished game: the portal name, and the rating before plus its change. */
	export type ReplaySide = { name: string | null; rating: number | null; delta: number | null };

	/** A finished game as plain data (the page reads it from the mirror). */
	export type ReplayGame = {
		id: string;
		/** UCI, one per ply. */
		moves: readonly string[];
		/** Centiseconds; `clk[i]` is the mover's clock after ply `i + 1`. */
		clk: readonly number[];
		init: number;
		inc: number;
		rated: boolean;
		/** Arena's perf name (`blitz`...), null for one this portal does not know. */
		perf: string | null;
		status: string;
		result: string;
		white: ReplaySide;
		black: ReplaySide;
	};
</script>

<script lang="ts">
	// A finished game replayed from data the page already has: a board stepper (buttons and the
	// arrow keys), the SAN move list, the clocks after every ply and a PGN link. No socket.
	import { clockAfterPly, formatControl, replay, type Side } from '#lib/arena-client/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import Board from './Board.svelte';
	import { boardLabels, resultText, signed } from './i18n.ts';
	import MoveList from './MoveList.svelte';
	import PlayerBar from './PlayerBar.svelte';

	let { game, pgnHref }: { game: ReplayGame; pgnHref: string } = $props();

	const { t } = useI18n();
	const labels = $derived(boardLabels(t));

	const played = $derived(replay(game.moves));
	const plies = $derived(played.sans.length);
	/** The ply shown: the final position first. */
	let viewPly = $state<number | null>(null);
	let flipped = $state(false);
	const shownPly = $derived(viewPly === null ? plies : Math.min(viewPly, plies));
	const lastMove = $derived(shownPly > 0 ? (game.moves[shownPly - 1] ?? null) : null);
	const clock = $derived(clockAfterPly(game.init, game.clk, shownPly));
	const orientation = $derived<Side>(flipped ? 'b' : 'w');
	const top = $derived<Side>(orientation === 'w' ? 'b' : 'w');
	const sides = $derived({ w: game.white, b: game.black });

	const ratingLine = $derived(
		game.white.delta !== null && game.black.delta !== null
			? t('play.rating.players', {
					white: game.white.name ?? t('play.colour.w'),
					wdelta: signed(game.white.delta),
					black: game.black.name ?? t('play.colour.b'),
					bdelta: signed(game.black.delta)
				})
			: null
	);

	function go(ply: number): void {
		viewPly = ply >= plies ? null : Math.max(0, ply);
	}

	function onkeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest('input, textarea, select, [role="grid"], [role="dialog"]')) return;
		const to = {
			ArrowLeft: shownPly - 1,
			ArrowRight: shownPly + 1,
			Home: 0,
			End: plies
		}[event.key];
		if (to === undefined) return;
		event.preventDefault();
		go(to);
	}
</script>

<svelte:window {onkeydown} />

<div
	class="grid gap-4 md:grid-cols-[minmax(0,34rem)_minmax(16rem,1fr)] md:items-start"
	data-testid="replay"
>
	<div class="flex flex-col gap-2">
		<PlayerBar
			side={top}
			name={sides[top].name}
			rating={sides[top].rating}
			{clock}
			serverClock={null}
			active={false}
		/>
		<Board fen={played.fens[shownPly]!} {orientation} {lastMove} {labels} />
		<PlayerBar
			side={orientation}
			name={sides[orientation].name}
			rating={sides[orientation].rating}
			{clock}
			serverClock={null}
			active={false}
		/>
		<div class="flex flex-wrap items-center gap-1" data-testid="replay-stepper">
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.first')}
				onclick={() => go(0)}>⏮</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.prev')}
				onclick={() => go(shownPly - 1)}>◀</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.next')}
				onclick={() => go(shownPly + 1)}>▶</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.last')}
				onclick={() => go(plies)}>⏭</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.flip')}
				aria-pressed={flipped}
				onclick={() => (flipped = !flipped)}>⇅</SuiButton
			>
		</div>
	</div>

	<div class="flex flex-col gap-4">
		<div class="flex flex-wrap items-center gap-2 text-sm">
			<Badge variant="secondary">{formatControl(game.init, game.inc)}</Badge>
			{#if game.perf}
				<Badge variant="outline">{t(`play.perf.${game.perf}` as TranslationKey)}</Badge>
			{/if}
			<Badge variant="outline">{t(game.rated ? 'play.game.rated' : 'play.game.casual')}</Badge
			>
		</div>

		<p
			class="bg-surface-2 rounded-lg p-3 text-center text-lg font-semibold"
			data-testid="replay-result"
		>
			{resultText(t, game.result, game.status)}
		</p>

		{#if ratingLine}
			<p class="text-sm">{ratingLine}</p>
		{/if}

		<div>
			<SuiButton variant="outline" href={pgnHref} download="{game.id}.pgn" data-testid="pgn">
				{t('play.game.pgn')}
			</SuiButton>
		</div>

		<MoveList sans={played.sans} current={shownPly} onselect={go} />
	</div>
</div>
