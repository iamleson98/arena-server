<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import AdminTime from '#lib/components/admin-season/AdminTime.svelte';
	import FinaliseChecklist from '#lib/components/admin-season/FinaliseChecklist.svelte';
	import FinalistReport from '#lib/components/admin-season/FinalistReport.svelte';
	import PodiumPanel from '#lib/components/admin-season/PodiumPanel.svelte';
	import StateChip from '#lib/components/admin-season/StateChip.svelte';
	import TieResolution from '#lib/components/admin-season/TieResolution.svelte';
	import TrophiesPanel from '#lib/components/admin-season/TrophiesPanel.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import { SEASON_STATUS_KEYS, SEASON_STATUS_TONE } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t, locale } = useI18n();
	const final = $derived(data.preview.kind === 'already_final');
</script>

<svelte:head><title>{t('adminseason.review.title', { name: data.season.name })}</title></svelte:head
>

<a
	class="text-text-muted mb-3 inline-block text-sm underline"
	href={adminHref('/admin/review', locale)}
>
	{t('adminseason.back')}
</a>
<PageHeader
	title={t('adminseason.review.title', { name: data.season.name })}
	description={t('adminseason.review.intro')}
>
	{#snippet actions()}
		<StateChip
			status={data.season.status}
			keys={SEASON_STATUS_KEYS}
			tones={SEASON_STATUS_TONE}
		/>
		{#if data.season.reviewEndsAt !== null}
			<span class="text-text-muted text-sm">
				{t('adminseason.review.index.window')}: <AdminTime at={data.season.reviewEndsAt} />
			</span>
		{/if}
	{/snippet}
</PageHeader>

<div class="grid gap-6">
	{#if data.preview.kind === 'ok'}
		<FinaliseChecklist preview={data.preview.preview} status={data.season.status} />
		<PodiumPanel preview={data.preview.preview} history={data.history} names={data.names} />
		{#if data.preview.preview.podium.ties.length > 0 || data.preview.preview.decision}
			<TieResolution preview={data.preview.preview} names={data.names} />
		{/if}
	{:else if data.preview.kind === 'already_final'}
		<PodiumPanel preview={null} history={data.history} names={data.names} />
	{:else if data.preview.kind === 'invalid_input'}
		<p class="text-danger text-sm" role="alert">{t('adminseason.err.invalid_scoring')}</p>
	{/if}

	{#if data.report}
		<FinalistReport
			report={data.report}
			opponents={data.opponents}
			names={data.names}
			seasonId={data.season.id}
			canDisqualify={!final}
		/>
	{:else}
		<EmptyNote text={t('adminseason.report.empty')} />
	{/if}

	{#if final}
		<TrophiesPanel
			seasonId={data.season.id}
			trophies={data.trophies}
			watch={data.watch}
			suggestions={data.suggestions}
			candidates={data.candidates}
			names={data.names}
		/>
	{/if}
</div>
