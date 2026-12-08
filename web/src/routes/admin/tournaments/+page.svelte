<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import SeasonPicker from '#lib/components/admin-season/SeasonPicker.svelte';
	import TournamentsView from '#lib/components/admin-season/TournamentsView.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t, locale } = useI18n();
</script>

<svelte:head><title>{t('adminseason.tournaments.title')}</title></svelte:head>

<PageHeader
	title={t('adminseason.tournaments.title')}
	description={t('adminseason.tournaments.intro')}
>
	{#snippet actions()}
		{#if data.season}
			<SuiButton
				variant="outline"
				size="sm"
				href={adminHref(`/admin/seasons/${data.season.id}`, locale)}
			>
				{t('adminseason.tournaments.planner')}
			</SuiButton>
		{/if}
	{/snippet}
</PageHeader>

{#if data.season === null || data.model === null}
	<EmptyNote text={t('adminseason.noSeason')} />
{:else}
	<SeasonPicker path="/admin/tournaments" seasons={data.seasons} seasonId={data.season.id} />
	<TournamentsView model={data.model} organizerReady={data.organizerReady} now={data.serverNow} />
{/if}
