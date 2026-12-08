<script lang="ts">
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import ParticipantsView from '#lib/components/admin-season/ParticipantsView.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t, locale } = useI18n();
</script>

<svelte:head><title>{t('adminseason.participants.title')}</title></svelte:head>

<PageHeader
	title={t('adminseason.participants.title')}
	description={t('adminseason.participants.intro')}
/>

{#if data.season === null || data.model === null}
	<EmptyNote text={t('adminseason.noSeason')}>
		<SuiButton href={adminHref('/admin/seasons/new', locale)}
			>{t('adminseason.seasons.new')}</SuiButton
		>
	</EmptyNote>
{:else}
	<ParticipantsView
		seasons={data.seasons}
		season={data.season}
		model={data.model}
		filters={data.filters}
		bands={data.bands}
	/>
{/if}
