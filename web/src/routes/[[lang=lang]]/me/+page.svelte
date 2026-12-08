<script lang="ts">
	import MeView from '#lib/components/account/MeView.svelte';
	import AccountSettings from '#lib/components/auth/AccountSettings.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	let { data } = $props();
	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t('account.me.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[70rem] px-(--gutter) py-8">
	<h1 class="text-text mb-6">{t('account.me.title')}</h1>
	<MeView />
	<AccountSettings googleEnabled={data.googleEnabled} />
</section>
