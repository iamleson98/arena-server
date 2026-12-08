<script lang="ts">
	import AcceptRules from '#lib/components/play/AcceptRules.svelte';
	import Seo from '#lib/components/site/Seo.svelte';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	let { data } = $props();
	const { t, localized } = useI18n();
	const backHref = $derived(data.returnTo ?? localized('/play'));
</script>

<Seo
	title={t('play.rules.title')}
	description={t('play.rules.description')}
	path="/play/rules"
	noindex
/>

<section class="mx-auto flex max-w-[44rem] flex-col gap-4 px-(--gutter) py-6">
	<h1 class="text-text">{t('play.rules.title')}</h1>
	{#if data.rules}
		<p class="text-text-muted">{t('play.rules.intro')}</p>
		<AcceptRules
			version={data.rules.version}
			effectiveAt={data.rules.effectiveAt}
			blocks={data.rules.blocks}
			{backHref}
		/>
	{:else}
		<div class="bg-surface border-border flex flex-col items-start gap-3 rounded-xl border p-4">
			<p class="text-text">{t('play.rules.empty')}</p>
			<SuiButton href={backHref} size="lg" class="min-h-11">{t('play.rules.back')}</SuiButton>
		</div>
	{/if}
</section>
