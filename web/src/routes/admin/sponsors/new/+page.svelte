<script lang="ts">
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import SponsorForm from '#lib/components/admin/SponsorForm.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import { useI18n } from '#lib/i18n/index.js';

	const { t, locale } = useI18n();
</script>

<svelte:head><title>{t('admin.sponsors.new')} - {t('admin.shell.title')}</title></svelte:head>

<a class="text-primary mb-2 inline-block text-sm" href={adminHref('/admin/sponsors', locale)}>
	{t('admin.sponsors.back')}
</a>
<PageHeader title={t('admin.sponsors.new')} description={t('admin.sponsors.newIntro')} />
<SponsorForm actionName="create" />
