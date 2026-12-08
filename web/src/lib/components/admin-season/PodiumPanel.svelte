<script lang="ts">
	import Panel from '#lib/components/admin/Panel.svelte';
	import type { PodiumView } from '#lib/features/admin/appeals/context.server.js';
	import type { HistoryEntry, PodiumNames } from '#lib/features/admin/review/model.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import type { FinalisePreview } from '#lib/server/standings/index.js';
	import AdminTime from './AdminTime.svelte';
	import PodiumDiff from './PodiumDiff.svelte';

	// The provisional podium as the mirror gives it right now, and every change that moved it.
	let {
		preview,
		history,
		names
	}: {
		preview: FinalisePreview | null;
		history: HistoryEntry[];
		names: Record<string, string>;
	} = $props();
	const { t } = useI18n();

	const name = (id: string) => names[id] ?? id;
	const viewOf = (podium: PodiumNames | null): PodiumView | null =>
		podium
			? {
					places: podium.places.map((p) => ({ ...p, username: name(p.userId) })),
					ties: podium.ties.map((tie) => ({ ...tie, usernames: tie.userIds.map(name) }))
				}
			: null;
	const ACTION: Record<string, TranslationKey> = {
		'podium.provisional_changed': 'adminseason.history.podium.provisional_changed',
		'season.tie_decision': 'adminseason.history.season.tie_decision',
		'season.disqualify': 'adminseason.history.season.disqualify',
		'season.reinstate': 'adminseason.history.season.reinstate',
		'season.resync_requested': 'adminseason.history.season.resync_requested',
		'season.finalise': 'adminseason.history.season.finalise',
		'trophy.revoke': 'adminseason.history.trophy.revoke',
		'trophy.award': 'adminseason.history.trophy.award'
	};
	const places = $derived(preview?.podium.places ?? []);
	const ties = $derived(preview?.podium.ties ?? []);
</script>

<Panel title={t('adminseason.review.podium.title')} testid="podium">
	<p
		class="bg-surface-2 text-text-muted mb-3 inline-block rounded-full px-3 py-1 text-xs font-semibold"
		data-testid="provisional-badge"
	>
		{t('adminseason.review.podium.provisional')}
	</p>
	{#if places.length === 0 && ties.length === 0}
		<p class="text-text-muted text-sm" data-testid="podium-empty">
			{t('adminseason.review.podium.empty')}
		</p>
	{:else}
		<ol class="grid gap-1 text-sm" data-testid="podium-places">
			{#each places as place (place.place)}
				<li class="tabular-nums">
					<span class="text-text-muted">{place.place}.</span>
					<span class="text-text font-medium">{name(place.userId)}</span>
				</li>
			{/each}
			{#each ties as tie (tie.sharedPlace)}
				<li class="tabular-nums" data-testid="podium-tie">
					<span class="text-text-muted">{tie.sharedPlace}.</span>
					<span class="text-warn font-medium">{tie.userIds.map(name).join(' = ')}</span>
					<span class="text-text-muted">({t('adminseason.podium.tied')})</span>
				</li>
			{/each}
		</ol>
	{/if}

	<h3 class="text-text mt-6 mb-2 text-sm font-semibold">
		{t('adminseason.review.history.title')}
	</h3>
	{#if history.length === 0}
		<p class="text-text-muted text-sm">{t('adminseason.review.history.empty')}</p>
	{:else}
		<ol class="grid gap-3" data-testid="history">
			{#each history as entry (entry.seq)}
				<li class="border-border rounded-2xl border p-3 text-sm">
					<p class="text-text-muted">
						<AdminTime at={entry.at} />
						· {ACTION[entry.action] ? t(ACTION[entry.action]!) : entry.action}
						· {entry.actor}
						{#if entry.target && entry.action !== 'podium.provisional_changed' && entry.action !== 'season.tie_decision'}
							· {name(entry.target)}
						{/if}
					</p>
					{#if entry.reason}<p class="text-text mt-1 break-words">{entry.reason}</p>{/if}
					{#if entry.action === 'podium.provisional_changed'}
						<div class="mt-2">
							<PodiumDiff before={viewOf(entry.from)} after={viewOf(entry.to)} />
						</div>
					{/if}
				</li>
			{/each}
		</ol>
	{/if}
</Panel>
