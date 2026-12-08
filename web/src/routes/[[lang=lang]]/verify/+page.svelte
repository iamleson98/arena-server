<script lang="ts">
	import VerifyView from '#lib/components/auth/VerifyView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t('auth.verify.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="px-(--gutter) py-10">
	<VerifyView />
</div>
