<script lang="ts">
	import AppealView from '#lib/components/account/AppealView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t('account.appeal.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[44rem] px-(--gutter) py-8">
	<h1 class="text-text">{t('account.appeal.title')}</h1>
	<AppealView />
</section>
