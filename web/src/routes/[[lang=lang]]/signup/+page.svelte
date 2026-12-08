<script lang="ts">
	import SignUpView from '#lib/components/auth/SignUpView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t('auth.signup.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="px-(--gutter) py-10">
	<SignUpView googleEnabled={data.googleEnabled} />
</div>
