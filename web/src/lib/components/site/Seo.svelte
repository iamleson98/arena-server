<script lang="ts">
	import { page } from '$app/state';
	import { alternates, canonicalUrl, jsonLdText } from '#lib/features/seo.js';
	import { useI18n } from '#lib/i18n/index.js';

	let {
		title,
		description,
		path,
		jsonLd = [],
		noindex = false
	}: {
		title: string;
		description: string;
		/** The page's own path without the language prefix, no query. */
		path: string;
		jsonLd?: unknown[];
		noindex?: boolean;
	} = $props();
	const { t, locale } = useI18n();

	const origin = $derived(page.url.origin);
	const full = $derived(title === t('app.name') ? title : `${title} · ${t('app.name')}`);
</script>

<svelte:head>
	<title>{full}</title>
	<meta name="description" content={description} />
	<link rel="canonical" href={canonicalUrl(origin, path, locale)} />
	{#each alternates(origin, path) as alt (alt.hreflang)}
		<link rel="alternate" hreflang={alt.hreflang} href={alt.href} />
	{/each}
	{#if noindex}<meta name="robots" content="noindex" />{/if}
	<meta property="og:type" content="website" />
	<meta property="og:site_name" content={t('app.name')} />
	<meta property="og:title" content={full} />
	<meta property="og:description" content={description} />
	<meta property="og:url" content={canonicalUrl(origin, path, locale)} />
	<meta property="og:locale" content={locale === 'vi' ? 'vi_VN' : 'en_US'} />
	<meta property="og:image" content="{origin}/og-image.png" />
	<meta property="og:image:width" content="1200" />
	<meta property="og:image:height" content="630" />
	<meta name="twitter:card" content="summary_large_image" />
	{#each jsonLd as item, i (i)}
		<svelte:element this={'script'} type="application/ld+json"
			>{jsonLdText(item)}</svelte:element
		>
	{/each}
</svelte:head>
