<script lang="ts">
	// The moves in SAN, two per row; every move is a button that shows its position.
	import { useI18n } from '#lib/i18n/index.js';

	let {
		sans,
		current,
		onselect
	}: {
		sans: readonly string[];
		/** The ply shown on the board (1-based; 0 = the start). */
		current: number;
		onselect: (ply: number) => void;
	} = $props();

	const { t } = useI18n();
	let listEl: HTMLOListElement | undefined = $state();

	const rows = $derived(
		Array.from({ length: Math.ceil(sans.length / 2) }, (_, i) => ({
			n: i + 1,
			plies: [2 * i + 1, 2 * i + 2].filter((ply) => ply <= sans.length)
		}))
	);

	// keep the shown move in view inside the list (never scrolls the page)
	$effect(() => {
		const active = listEl?.querySelector<HTMLElement>('[aria-current="true"]');
		if (!listEl || !active) return;
		const top = active.offsetTop - listEl.offsetTop;
		if (
			top < listEl.scrollTop ||
			top > listEl.scrollTop + listEl.clientHeight - active.offsetHeight
		) {
			listEl.scrollTop = top - listEl.clientHeight / 2;
		}
	});
</script>

<section aria-labelledby="moves-title" class="flex min-h-0 flex-col gap-2">
	<h2 id="moves-title" class="text-text-muted text-sm font-semibold">{t('play.game.moves')}</h2>
	{#if sans.length === 0}
		<p class="text-text-muted text-sm">{t('play.game.noMoves')}</p>
	{:else}
		<ol bind:this={listEl} class="grid max-h-64 overflow-y-auto text-sm md:max-h-96">
			{#each rows as row (row.n)}
				<li class="grid grid-cols-[2.5rem_1fr_1fr] items-center">
					<span class="text-text-muted tabular-nums">{row.n}.</span>
					{#each row.plies as ply (ply)}
						<button
							type="button"
							class="hover:bg-surface-2 min-h-9 rounded px-2 text-left font-medium focus-visible:outline-2 focus-visible:outline-(--ring)"
							class:bg-surface-2={ply === current}
							aria-current={ply === current ? 'true' : undefined}
							onclick={() => onselect(ply)}>{sans[ply - 1]}</button
						>
					{/each}
				</li>
			{/each}
		</ol>
	{/if}
</section>
