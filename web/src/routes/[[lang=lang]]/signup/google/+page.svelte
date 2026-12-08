<script lang="ts">
	import GoogleSignupView from '#lib/components/auth/GoogleSignupView.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t('auth.signup.googleTitle')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="px-(--gutter) py-10">
	<GoogleSignupView />
</div>
