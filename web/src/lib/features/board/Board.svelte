<script lang="ts">
	// Our own board (no chessground, which is GPL): pointer drag and tap-tap, legal destinations,
	// one premove, the promotion picker, last-move and check highlights, coordinates, flip by
	// `orientation`, and a keyboard grid (arrows move, Enter or Space taps, Escape cancels). The
	// rules live in logic.ts; the server stays the authority on every move.
	import { untrack } from 'svelte';
	import type { BoardLabels } from './labels.ts';
	import {
		choosePromotion,
		destsFrom,
		drop,
		EMPTY_UI,
		isDark,
		isOwn,
		neighbour,
		onPosition,
		orientedSquares,
		parseUci,
		PROMOTIONS,
		readPosition,
		tap,
		toUci,
		type BoardUi,
		type Outcome,
		type Piece,
		type Promotion,
		type Side,
		type Square
	} from './logic.ts';
	import sprite from './pieces.svg?no-inline';

	type Props = {
		fen: string;
		orientation?: Side;
		/** The last move (UCI), highlighted. */
		lastMove?: string | null;
		/** The colour the user may move or premove; null for a spectator or a finished game. */
		movable?: Side | null;
		coordinates?: boolean;
		labels: BoardLabels;
		onmove?: (uci: string) => void;
	};

	let {
		fen,
		orientation = 'w',
		lastMove = null,
		movable = null,
		coordinates = true,
		labels,
		onmove
	}: Props = $props();

	const DRAG_THRESHOLD_PX = 4;

	let boardEl: HTMLDivElement | undefined = $state();
	let pickerEl: HTMLDivElement | undefined = $state();
	let ui = $state<BoardUi>(EMPTY_UI);
	let drag = $state<{
		from: Square;
		pointerId: number;
		startX: number;
		startY: number;
		x: number;
		y: number;
		moved: boolean;
		wasSelected: boolean;
	} | null>(null);
	// svelte-ignore state_referenced_locally
	let focusSq = $state<Square>(orientation === 'w' ? 'e2' : 'e7');

	const position = $derived(readPosition(fen));
	const ctx = $derived({ position, movable });
	const rows = $derived(orientedSquares(orientation));
	const dests = $derived(new Set(ui.selected ? destsFrom(ctx, ui.selected) : []));
	const last = $derived(lastMove ? parseUci(lastMove) : null);

	function apply(out: Outcome): void {
		ui = out.ui;
		if (out.move) onmove?.(toUci(out.move));
	}

	// A new position (or a change of who may move): keep or drop the selection, play the premove.
	$effect(() => {
		const current = ctx;
		untrack(() => apply(onPosition(current, ui)));
	});

	// The picker takes the focus while it is open.
	$effect(() => {
		if (ui.promotion && pickerEl) pickerEl.querySelector('button')?.focus();
	});

	function squareAt(x: number, y: number): Square | null {
		if (!boardEl) return null;
		const rect = boardEl.getBoundingClientRect();
		const col = Math.floor(((x - rect.left) / rect.width) * 8);
		const row = Math.floor(((y - rect.top) / rect.height) * 8);
		if (col < 0 || col > 7 || row < 0 || row > 7) return null;
		return rows[row]![col]!;
	}

	function onpointerdown(event: PointerEvent): void {
		if (event.button !== 0 || movable === null || ui.promotion) return;
		const sq = squareAt(event.clientX, event.clientY);
		if (!sq) return;
		focusSq = sq;
		if (ui.selected !== null && ui.selected !== sq && dests.has(sq)) {
			apply(tap(ctx, ui, sq));
			return;
		}
		if (isOwn(ctx, sq)) {
			event.preventDefault();
			const wasSelected = ui.selected === sq;
			ui = { ...ui, selected: sq };
			drag = {
				from: sq,
				pointerId: event.pointerId,
				startX: event.clientX,
				startY: event.clientY,
				x: event.clientX,
				y: event.clientY,
				moved: false,
				wasSelected
			};
			boardEl?.setPointerCapture(event.pointerId);
			return;
		}
		apply(tap(ctx, ui, sq));
	}

	function onpointermove(event: PointerEvent): void {
		if (!drag || event.pointerId !== drag.pointerId) return;
		drag.x = event.clientX;
		drag.y = event.clientY;
		if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) > DRAG_THRESHOLD_PX) {
			drag.moved = true;
		}
	}

	function onpointerup(event: PointerEvent): void {
		if (!drag || event.pointerId !== drag.pointerId) return;
		const done = drag;
		drag = null;
		if (done.moved) {
			const to = squareAt(event.clientX, event.clientY);
			if (to !== done.from) {
				apply(drop(ctx, ui, done.from, to));
				return;
			}
		}
		// a second tap on the selected piece puts it down
		if (done.wasSelected) ui = { ...ui, selected: null };
	}

	function onpointercancel(): void {
		drag = null;
	}

	/** Keyboard activation only: pointer input is handled by the pointer events above. */
	function onSquareClick(event: MouseEvent, sq: Square): void {
		if (event.detail !== 0) return;
		focusSq = sq;
		apply(tap(ctx, ui, sq));
	}

	function onkeydown(event: KeyboardEvent): void {
		const dir = (
			{ ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' } as const
		)[event.key as 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'];
		if (dir) {
			event.preventDefault();
			focusSq = neighbour(focusSq, orientation, dir);
			boardEl?.querySelector<HTMLButtonElement>(`[data-square="${focusSq}"]`)?.focus();
		} else if (event.key === 'Escape') {
			ui = ui.promotion
				? choosePromotion(ui, null).ui
				: { ...ui, selected: null, premove: null };
		}
	}

	function choose(piece: Promotion | null): void {
		apply(choosePromotion(ui, piece));
		boardEl?.querySelector<HTMLButtonElement>(`[data-square="${focusSq}"]`)?.focus();
	}

	const pieceId = (piece: Piece) => `${piece.color}${piece.type.toUpperCase()}`;

	function squareLabel(sq: Square): string {
		const piece = position.pieces.get(sq);
		const parts: string[] = [sq];
		if (piece) parts.push(labels.piece(piece));
		if (ui.selected === sq) parts.push(labels.selected);
		if (dests.has(sq)) parts.push(labels.destination);
		if (last && (last.from === sq || last.to === sq)) parts.push(labels.lastMove);
		if (position.check === sq) parts.push(labels.check);
		if (ui.premove && (ui.premove.from === sq || ui.premove.to === sq)) {
			parts.push(labels.premove);
		}
		return parts.join(', ');
	}

	const floating = $derived.by(() => {
		if (!drag?.moved || !boardEl) return null;
		const piece = position.pieces.get(drag.from);
		if (!piece) return null;
		const rect = boardEl.getBoundingClientRect();
		const size = rect.width / 8;
		return {
			piece,
			size,
			x: drag.x - rect.left - size / 2,
			y: drag.y - rect.top - size / 2
		};
	});
</script>

<div class="board-wrap">
	<!-- svelte-ignore a11y_interactive_supports_focus -->
	<div
		bind:this={boardEl}
		class="board"
		class:interactive={movable !== null}
		role="grid"
		aria-label={labels.board}
		{onpointerdown}
		{onpointermove}
		{onpointerup}
		{onpointercancel}
		{onkeydown}
	>
		{#each rows as row, r (r)}
			<div class="row" role="row">
				{#each row as sq, c (sq)}
					{@const piece = position.pieces.get(sq)}
					<button
						type="button"
						role="gridcell"
						data-square={sq}
						class="sq"
						class:dark={isDark(sq)}
						class:last={last !== null && (last.from === sq || last.to === sq)}
						class:selected={ui.selected === sq}
						class:premove={ui.premove !== null &&
							(ui.premove.from === sq || ui.premove.to === sq)}
						class:check={position.check === sq}
						tabindex={sq === focusSq ? 0 : -1}
						aria-label={squareLabel(sq)}
						aria-selected={ui.selected === sq}
						onclick={(event) => onSquareClick(event, sq)}
					>
						{#if piece}
							<svg
								class="piece"
								class:ghost={drag?.moved === true && drag.from === sq}
								viewBox="0 0 100 100"
								aria-hidden="true"><use href="{sprite}#{pieceId(piece)}" /></svg
							>
						{/if}
						{#if dests.has(sq)}
							<span
								class="dest"
								class:capture={piece !== undefined}
								aria-hidden="true"
							></span>
						{/if}
						{#if coordinates && c === 0}
							<span class="coord rank" data-coord={sq[1]} aria-hidden="true"></span>
						{/if}
						{#if coordinates && r === 7}
							<span class="coord file" data-coord={sq[0]} aria-hidden="true"></span>
						{/if}
					</button>
				{/each}
			</div>
		{/each}

		{#if floating}
			<svg
				class="piece floating"
				viewBox="0 0 100 100"
				aria-hidden="true"
				style="width:{floating.size}px;height:{floating.size}px;transform:translate({floating.x}px,{floating.y}px)"
				><use href="{sprite}#{pieceId(floating.piece)}" /></svg
			>
		{/if}
	</div>

	{#if ui.promotion && movable}
		<div
			bind:this={pickerEl}
			class="picker"
			role="dialog"
			aria-modal="true"
			aria-label={labels.promotionTitle}
			tabindex="-1"
			onkeydown={(event) => {
				if (event.key === 'Escape') {
					event.stopPropagation();
					choose(null);
				}
			}}
		>
			<div class="picker-card">
				<p class="picker-title">{labels.promotionTitle}</p>
				<div class="picker-row">
					{#each PROMOTIONS as type (type)}
						<button
							type="button"
							class="picker-piece"
							aria-label={labels.promotionPiece(type)}
							onclick={() => choose(type)}
						>
							<svg viewBox="0 0 100 100" aria-hidden="true"
								><use href="{sprite}#{pieceId({ type, color: movable })}" /></svg
							>
						</button>
					{/each}
				</div>
				<button type="button" class="picker-cancel" onclick={() => choose(null)}>
					{labels.cancel}
				</button>
			</div>
		</div>
	{/if}
</div>

<style>
	.board-wrap {
		position: relative;
		width: 100%;
		aspect-ratio: 1;
		--sq-light: #ecdab9;
		--sq-dark: #ae8a68;
		--sq-last: rgb(155 199 0 / 0.41);
		--sq-selected: rgb(20 85 30 / 0.5);
		--sq-premove: rgb(20 30 85 / 0.45);
		--sq-dest: rgb(20 85 30 / 0.5);
	}
	.board {
		position: relative;
		display: grid;
		grid-template-rows: repeat(8, 1fr);
		width: 100%;
		height: 100%;
		border-radius: 0.375rem;
		overflow: hidden;
		user-select: none;
		-webkit-user-select: none;
	}
	.board.interactive {
		touch-action: none;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(8, 1fr);
	}
	.sq {
		position: relative;
		display: block;
		padding: 0;
		border: 0;
		margin: 0;
		background: var(--sq-light);
		cursor: default;
		-webkit-tap-highlight-color: transparent;
	}
	.sq.dark {
		background: var(--sq-dark);
	}
	.interactive .sq {
		cursor: pointer;
	}
	.sq::after {
		content: '';
		position: absolute;
		inset: 0;
		pointer-events: none;
	}
	.sq.last::after {
		background: var(--sq-last);
	}
	.sq.premove::after {
		background: var(--sq-premove);
	}
	.sq.selected::after {
		background: var(--sq-selected);
	}
	.sq.check::after {
		background: radial-gradient(
			ellipse at center,
			rgb(255 0 0 / 1) 0%,
			rgb(231 0 0 / 1) 25%,
			rgb(169 0 0 / 0) 89%,
			rgb(158 0 0 / 0) 100%
		);
	}
	.sq:focus-visible {
		outline: 3px solid var(--ring);
		outline-offset: -3px;
		z-index: 1;
	}
	.piece {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		z-index: 1;
		pointer-events: none;
	}
	.piece.ghost {
		opacity: 0.35;
	}
	.piece.floating {
		inset: auto;
		top: 0;
		left: 0;
		z-index: 3;
		filter: drop-shadow(0 4px 6px rgb(0 0 0 / 0.35));
	}
	.dest {
		position: absolute;
		left: 50%;
		top: 50%;
		width: 30%;
		height: 30%;
		transform: translate(-50%, -50%);
		border-radius: 50%;
		background: var(--sq-dest);
		z-index: 2;
		pointer-events: none;
	}
	.dest.capture {
		width: 100%;
		height: 100%;
		background: radial-gradient(transparent 0%, transparent 79%, var(--sq-dest) 80%);
	}
	.coord {
		position: absolute;
		z-index: 2;
		font-size: clamp(0.55rem, 2.2vw, 0.75rem);
		font-weight: 600;
		line-height: 1;
		pointer-events: none;
		color: var(--sq-dark);
	}
	/* drawn by CSS: the square's name already says it, so its text stays out of the label */
	.coord::before {
		content: attr(data-coord);
	}
	.sq.dark .coord {
		color: var(--sq-light);
	}
	.coord.rank {
		top: 0.15rem;
		left: 0.2rem;
	}
	.coord.file {
		bottom: 0.15rem;
		right: 0.2rem;
	}
	.picker {
		position: absolute;
		inset: 0;
		z-index: 4;
		display: grid;
		place-items: center;
		background: rgb(0 0 0 / 0.45);
		border-radius: 0.375rem;
	}
	.picker-card {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.5rem;
		padding: 0.75rem;
		border-radius: 0.75rem;
		background: var(--surface);
		color: var(--text);
		box-shadow: var(--shadow-card);
	}
	.picker-title {
		font-weight: 600;
	}
	.picker-row {
		display: flex;
		gap: 0.25rem;
	}
	.picker-piece {
		width: 3.5rem;
		height: 3.5rem;
		border-radius: 0.5rem;
		background: var(--sq-light);
		border: 0;
		padding: 0.25rem;
	}
	.picker-piece svg {
		width: 100%;
		height: 100%;
	}
	.picker-piece:focus-visible,
	.picker-cancel:focus-visible {
		outline: 3px solid var(--ring);
		outline-offset: 2px;
	}
	.picker-cancel {
		min-height: 2.75rem;
		padding: 0 1rem;
		border-radius: 0.5rem;
		color: var(--text-muted);
		background: transparent;
		border: 0;
	}
</style>
