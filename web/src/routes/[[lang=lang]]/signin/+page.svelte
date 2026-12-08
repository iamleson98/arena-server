<script lang="ts">
	import SignInView from '#lib/components/auth/SignInView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t('auth.signin.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="px-(--gutter) py-10">
	<SignInView googleEnabled={data.googleEnabled} />
</div>
