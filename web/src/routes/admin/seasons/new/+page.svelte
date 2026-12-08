<script lang="ts">
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import SeasonForm from '#lib/components/admin-season/SeasonForm.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t, locale } = useI18n();
</script>

<svelte:head><title>{t('adminseason.new.title')}</title></svelte:head>

<a
	class="text-text-muted mb-3 inline-block text-sm underline"
	href={adminHref('/admin/seasons', locale)}
>
	{t('adminseason.back')}
</a>
<PageHeader title={t('adminseason.new.title')} description={t('adminseason.new.intro')} />
<SeasonForm mode="create" values={data.values} rulesVersions={data.rulesVersions} />
