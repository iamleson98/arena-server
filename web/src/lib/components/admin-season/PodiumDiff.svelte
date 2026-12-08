<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';
	import type { PodiumView } from '#lib/features/admin/appeals/context.server.js';

	// A podium before and after something: each place with its player, a mark where it changed.
	let { before, after }: { before: PodiumView | null; after: PodiumView | null } = $props();
	const { t } = useI18n();

	const lines = (view: PodiumView | null): { key: string; place: number; text: string }[] =>
		view
			? [
					...view.places.map((p) => ({
						key: `p${p.place}`,
						place: p.place,
						text: p.username
					})),
					...view.ties.map((tie) => ({
						key: `t${tie.place}`,
						place: tie.place,
						text: `${tie.usernames.join(' = ')} (${t('adminseason.podium.tied')})`
					}))
				].sort((a, b) => a.place - b.place)
			: [];
	const left = $derived(lines(before));
	const right = $derived(lines(after));
	const same = $derived(JSON.stringify(left) === JSON.stringify(right));
</script>

<div class="grid gap-3 sm:grid-cols-2" data-testid="podium-diff">
	{#each [{ title: t('adminseason.podium.before'), rows: left }, { title: t('adminseason.podium.after'), rows: right }] as side (side.title)}
		<div class="bg-surface-2 rounded-2xl p-3">
			<h4 class="text-text mb-1 text-xs font-semibold uppercase">{side.title}</h4>
			{#if side.rows.length === 0}
				<p class="text-text-muted text-sm">{t('adminseason.podium.none')}</p>
			{:else}
				<ol class="grid gap-0.5 text-sm">
					{#each side.rows as row (row.key)}
						<li class="tabular-nums">
							<span class="text-text-muted">{row.place}.</span>
							{row.text}
						</li>
					{/each}
				</ol>
			{/if}
		</div>
	{/each}
</div>
<p class="mt-2 text-sm {same ? 'text-text-muted' : 'text-warn font-medium'}" role="status">
	{same ? t('adminseason.podium.unchanged') : t('adminseason.podium.changed')}
</p>
