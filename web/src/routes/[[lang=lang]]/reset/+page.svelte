<script lang="ts">
	import ResetView from '#lib/components/auth/ResetView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t('auth.reset.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="px-(--gutter) py-10">
	<ResetView />
</div>
