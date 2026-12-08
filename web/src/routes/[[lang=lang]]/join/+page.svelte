<script lang="ts">
	import JoinFlow from '#lib/components/account/JoinFlow.svelte';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const { t, localized } = useI18n();
</script>

<svelte:head>
	<title>{t('account.join.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[40rem] px-(--gutter) py-10">
	<h1 class="text-text">{t('account.join.title')}</h1>
	{#if data.seasonName}
		<p class="text-text-muted mt-2">{data.seasonName}</p>
	{/if}
	<p class="text-text-muted mt-4">{t('account.join.landing')}</p>
	<p class="mt-4">
		<a class="text-text underline" href={localized('/rules')}>{t('account.join.rules.open')}</a>
	</p>
</section>

<JoinFlow rules={data.rules} />
