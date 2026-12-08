<script lang="ts">
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import InvitesPanel from '#lib/components/admin-season/InvitesPanel.svelte';
	import SchedulePlanner from '#lib/components/admin-season/SchedulePlanner.svelte';
	import SeasonForm from '#lib/components/admin-season/SeasonForm.svelte';
	import SeasonOverview from '#lib/components/admin-season/SeasonOverview.svelte';
	import StateChip from '#lib/components/admin-season/StateChip.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import {
		SEASON_STATUS_KEYS,
		SEASON_STATUS_TONE,
		pageHref
	} from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t, locale } = useI18n();
</script>

<svelte:head><title>{data.season.name}</title></svelte:head>

<a
	class="text-text-muted mb-3 inline-block text-sm underline"
	href={adminHref('/admin/seasons', locale)}
>
	{t('adminseason.back')}
</a>
<PageHeader title={data.season.name}>
	{#snippet actions()}
		<StateChip
			status={data.season.status}
			keys={SEASON_STATUS_KEYS}
			tones={SEASON_STATUS_TONE}
		/>
		<!-- evidence pages: a full page load (a client navigation could not ask for the step-up), no prefetch -->
		<a
			class="border-border text-text hover:bg-surface-2 inline-flex min-h-9 items-center rounded-full border px-4 text-sm"
			href={pageHref('/admin/participants', { season: data.season.id }, locale)}
			data-sveltekit-reload
			data-sveltekit-preload-data="off"
		>
			{t('adminseason.nav.participants')}
		</a>
		<SuiButton
			variant="outline"
			size="sm"
			href={pageHref('/admin/tournaments', { season: data.season.id }, locale)}
		>
			{t('adminseason.nav.tournaments')}
		</SuiButton>
		<!-- evidence: a full page load (a client navigation could not ask for the step-up), no prefetch -->
		<a
			class="border-border text-text hover:bg-surface-2 inline-flex min-h-9 items-center rounded-full border px-4 text-sm"
			href={adminHref(`/admin/review/${data.season.id}`, locale)}
			data-sveltekit-reload
			data-sveltekit-preload-data="off"
		>
			{t('adminseason.nav.review')}
		</a>
	{/snippet}
</PageHeader>

<div class="grid gap-6">
	{#if data.overview}<SeasonOverview overview={data.overview} />{/if}
	<SchedulePlanner planner={data.planner} />
	<InvitesPanel invites={data.invites} final={data.season.status === 'final'} />
	{#if data.season.status === 'final'}
		<p class="text-text-muted text-sm" data-testid="final-note">
			{t('adminseason.final.locked')}
		</p>
	{:else}
		<div>
			<h2 class="text-text mb-3 text-lg">{t('adminseason.edit.title')}</h2>
			<SeasonForm
				mode="edit"
				values={data.values}
				status={data.season.status}
				rulesVersions={data.rulesVersions}
			/>
		</div>
	{/if}
</div>
