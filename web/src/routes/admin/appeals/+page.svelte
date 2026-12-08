<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import AdminTime from '#lib/components/admin-season/AdminTime.svelte';
	import AppealsView from '#lib/components/admin-season/AppealsView.svelte';
	import SeasonPicker from '#lib/components/admin-season/SeasonPicker.svelte';
	import { APPEAL_STATUS_KEYS } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t } = useI18n();
</script>

<svelte:head><title>{t('adminseason.appeals.title')}</title></svelte:head>

<PageHeader title={t('adminseason.appeals.title')} description={t('adminseason.appeals.intro')} />

{#if data.season === null}
	<EmptyNote text={t('adminseason.noSeason')} />
{:else}
	<SeasonPicker
		path="/admin/appeals"
		seasons={data.seasons}
		seasonId={data.season.id}
		filters={[
			{
				name: 'status',
				label: t('adminseason.participants.col.status'),
				value: data.status,
				items: [
					{ value: '', label: t('adminseason.filter.all') },
					...Object.entries(APPEAL_STATUS_KEYS).map(([value, key]) => ({
						value,
						label: t(key)
					}))
				]
			}
		]}
	/>
	{#if data.season.reviewEndsAt !== null}
		<p class="text-text-muted mb-4 text-sm">
			{t('adminseason.appeals.window')}: <AdminTime at={data.season.reviewEndsAt} />
		</p>
	{/if}
	<AppealsView appeals={data.appeals} now={data.serverNow} frozen={data.season.frozen} />
{/if}
