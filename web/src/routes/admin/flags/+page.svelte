<script lang="ts">
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import FlagsView from '#lib/components/admin-season/FlagsView.svelte';
	import SeasonPicker from '#lib/components/admin-season/SeasonPicker.svelte';
	import { FLAG_STATUS_KEYS } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t } = useI18n();
</script>

<svelte:head><title>{t('adminseason.flags.title')}</title></svelte:head>

<PageHeader title={t('adminseason.flags.title')} description={t('adminseason.flags.intro')} />

<SeasonPicker
	path="/admin/flags"
	seasons={[{ id: '', name: t('adminseason.filter.allSeasons') }, ...data.seasons]}
	seasonId={data.seasonId}
	filters={[
		{
			name: 'status',
			label: t('adminseason.participants.col.status'),
			value: data.status,
			items: [
				{ value: 'all', label: t('adminseason.filter.all') },
				...Object.entries(FLAG_STATUS_KEYS).map(([value, key]) => ({
					value,
					label: t(key)
				}))
			]
		}
	]}
/>
<FlagsView model={data.model} status={data.status} seasonId={data.seasonId} />
