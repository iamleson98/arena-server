<script lang="ts">
	import Panel from '#lib/components/admin/Panel.svelte';
	import type { Suggestion, TrophyRow, WatchRow } from '#lib/features/admin/review/model.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import ActionDialog from './ActionDialog.svelte';
	import AdminTime from './AdminTime.svelte';
	import AwardDialog from './AwardDialog.svelte';

	// After the final: the trophies, the revocation of one (never promotes anybody), the explicit
	// re-award of a vacated place, and the 180-day watch on the podium.
	let {
		seasonId,
		trophies,
		watch,
		suggestions,
		candidates,
		names
	}: {
		seasonId: string;
		trophies: TrophyRow[];
		watch: WatchRow[];
		suggestions: Suggestion[];
		candidates: { userId: number; rank: number }[];
		names: Record<number, string>;
	} = $props();
	const { t } = useI18n();

	const name = (id: number) => names[id] ?? String(id);
	let revoking = $state<TrophyRow | null>(null);
	let revokeOpen = $state(false);
	let awardOpen = $state(false);
	let awardRank = $state(1);
	let awardUser = $state('');
	let notice = $state('');

	const active = $derived(trophies.filter((row) => row.revokedAt === null));
	const revoked = $derived(trophies.filter((row) => row.revokedAt !== null));
	const vacated = $derived(
		[...new Set(revoked.map((row) => row.rank))].filter(
			(rank) => !active.some((row) => row.rank === rank)
		)
	);
	const options = $derived(
		candidates.map((c) => ({
			userId: String(c.userId),
			label: `${c.rank}. ${name(c.userId)}`
		}))
	);
	const suggestionFor = (rank: number) => suggestions.find((s) => s.rank === rank);
</script>

<Panel title={t('adminseason.review.trophies.title')} testid="trophies">
	<p class="text-text-muted mb-3 max-w-[70ch] text-sm">
		{t('adminseason.review.trophies.intro')}
	</p>
	{#if notice}<p class="text-success mb-3 text-sm" role="status">{notice}</p>{/if}

	{#if active.length === 0}
		<p class="text-text-muted text-sm">{t('adminseason.review.trophies.none')}</p>
	{:else}
		<ul class="grid gap-2" data-testid="trophy-list">
			{#each active as row (row.id)}
				<li
					class="border-border flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-3 text-sm"
					data-testid="trophy"
				>
					<div>
						<span class="text-text-muted tabular-nums">{row.rank}.</span>
						<span class="text-text font-medium">{name(row.userId)}</span>
						{#if row.shared}<span class="text-text-muted"
								>({t('adminseason.podium.tied')})</span
							>{/if}
						<span class="text-text-muted block text-xs"
							><AdminTime at={row.awardedAt} /></span
						>
					</div>
					<SuiButton
						variant="outline"
						size="sm"
						color="error"
						onclick={() => {
							revoking = row;
							revokeOpen = true;
						}}
						data-testid="trophy-revoke"
					>
						{t('adminseason.review.revoke')}
					</SuiButton>
				</li>
			{/each}
		</ul>
	{/if}

	{#if vacated.length > 0}
		<div class="border-warn/50 mt-5 grid gap-3 rounded-2xl border p-4" data-testid="vacated">
			<h3 class="text-text text-sm font-semibold">{t('adminseason.review.vacated.title')}</h3>
			<p class="text-text-muted text-sm">{t('adminseason.review.vacated.body')}</p>
			{#each vacated as rank (rank)}
				{@const suggestion = suggestionFor(rank)}
				<div class="flex flex-wrap items-center justify-between gap-3 text-sm">
					<span class="text-text">
						{t('adminseason.review.vacated.rank', { rank })}
						{#if suggestion}
							<span class="text-text-muted" data-testid="suggestion">
								· {t('adminseason.review.vacated.suggest', {
									name: name(suggestion.userId),
									rank: suggestion.standingRank
								})}
							</span>
						{/if}
					</span>
					<SuiButton
						variant="outline"
						size="sm"
						onclick={() => {
							awardRank = rank;
							awardUser = suggestion ? String(suggestion.userId) : '';
							awardOpen = true;
						}}
						data-testid="award-open"
					>
						{t('adminseason.review.award')}
					</SuiButton>
				</div>
			{/each}
		</div>
	{/if}

	{#if revoked.length > 0}
		<details class="mt-4 text-sm">
			<summary class="text-text-muted cursor-pointer">
				{t('adminseason.review.revoked', { count: revoked.length })}
			</summary>
			<ul class="text-text-muted mt-2 grid gap-1">
				{#each revoked as row (row.id)}
					<li>
						{row.rank}. {name(row.userId)}: {row.reason ?? ''}
						{#if row.revokedAt}(<AdminTime at={row.revokedAt} />){/if}
					</li>
				{/each}
			</ul>
		</details>
	{/if}

	<h3 class="text-text mt-6 mb-2 text-sm font-semibold">{t('adminseason.review.watch.title')}</h3>
	<p class="text-text-muted mb-2 text-sm">{t('adminseason.review.watch.intro')}</p>
	{#if watch.length === 0}
		<p class="text-text-muted text-sm">{t('adminseason.review.watch.none')}</p>
	{:else}
		<ul class="grid gap-2 text-sm" data-testid="watch">
			{#each watch as row (row.userId)}
				<li class="border-border rounded-2xl border p-3">
					<span class="text-text-muted tabular-nums">{row.rank}.</span>
					<span class="text-text font-medium">{name(row.userId)}</span>
					<span class="text-text-muted block text-xs">
						{t('adminseason.review.watch.next')}: <AdminTime at={row.nextCheckAt} />
						· {t('adminseason.review.watch.until')}: <AdminTime at={row.watchUntil} />
					</span>
					{#if row.flags.length > 0}
						<span class="text-danger text-xs font-medium">{row.flags.join(', ')}</span>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</Panel>

<ActionDialog
	action="revoke"
	bind:open={revokeOpen}
	fields={{ reason: true, code: true }}
	title={t('adminseason.review.revoke.title', { name: revoking ? name(revoking.userId) : '' })}
	description={t('adminseason.review.revoke.body')}
	confirmLabel={t('adminseason.review.revoke')}
	hidden={{ seasonId, userId: revoking ? String(revoking.userId) : '' }}
	testid="trophy-revoke-form"
	onsuccess={() => {
		notice = t('adminseason.review.revoke.done');
	}}
/>
<AwardDialog
	bind:open={awardOpen}
	rank={awardRank}
	userId={awardUser}
	candidates={options}
	onsuccess={() => (notice = t('adminseason.review.award.done'))}
/>
