<script lang="ts">
	import RulesBody from '#lib/components/account/RulesBody.svelte';
	import {
		Accordion,
		AccordionContent,
		AccordionItem,
		AccordionTrigger
	} from '#lib/components/ui/accordion/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { formatDateIct } from '#lib/features/account/format.js';
	import { ldJson } from '#lib/features/rules/jsonld.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	// a data block, not a script that runs: Prettier would parse a literal type as JSON
	const LD_TYPE = 'application/ld+json';
	const { t, locale, localized } = useI18n();
	const title = $derived(t('account.rules.title'));
	const article = $derived(
		data.selected
			? ldJson({
					'@context': 'https://schema.org',
					'@type': 'Article',
					headline: `${t('account.rules.title')} ${data.selected.version}`,
					inLanguage: locale,
					datePublished: new Date(data.selected.effectiveAt).toISOString(),
					dateModified: new Date(data.selected.effectiveAt).toISOString(),
					author: { '@type': 'Organization', name: t('app.name') },
					publisher: { '@type': 'Organization', name: t('app.name') }
				})
			: ''
	);
</script>

<svelte:head>
	<title>{title} · {t('app.name')}</title>
	<meta name="description" content={t('account.rules.description')} />
	{#if article}
		<svelte:element this={'script'} type={LD_TYPE}>{article}</svelte:element>
	{/if}
</svelte:head>

<section class="mx-auto max-w-[70rem] px-(--gutter) py-8 print:max-w-none print:p-0">
	<h1 class="text-text">{title}</h1>

	{#if !data.selected}
		<div
			class="bg-surface border-border mt-6 rounded-(--radius-card) border p-8 text-center"
			data-testid="rules-empty"
		>
			<h2 class="text-text">{t('account.rules.empty.title')}</h2>
			<p class="text-text-muted mt-2">{t('account.rules.empty.body')}</p>
		</div>
	{:else}
		<p
			class="text-text-muted mt-2 flex flex-wrap items-center gap-2"
			data-testid="rules-version"
		>
			<Badge variant="secondary">{data.selected.version}</Badge>
			<span>
				{t('account.rules.effective', {
					date: formatDateIct(data.selected.effectiveAt, locale)
				})}
			</span>
			{#if data.selected.version !== data.current}
				<Badge variant="outline">{t('account.rules.past')}</Badge>
				<a class="text-text underline" href={localized('/rules')}
					>{t('account.rules.toCurrent')}</a
				>
			{/if}
		</p>
		{#if data.unknownVersion}
			<p class="text-text-muted mt-2 text-sm" role="status">{t('account.rules.unknown')}</p>
		{/if}
		<p class="text-text-muted mt-1 text-sm">{t('account.rules.authoritative')}</p>

		<div
			class="mt-6 grid gap-8 {data.outline.length > 0
				? 'lg:grid-cols-[16rem_1fr]'
				: ''} print:block"
		>
			{#if data.outline.length > 0}
				<aside class="lg:sticky lg:top-20 lg:self-start print:hidden">
					<nav aria-label={t('account.rules.toc')}>
						<h2 class="text-text text-base">{t('account.rules.toc')}</h2>
						<ol class="mt-2 grid gap-1 text-sm">
							{#each data.outline as item (item.id)}
								<li>
									<a
										class="text-text-muted hover:text-text flex min-h-11 items-center underline-offset-2 hover:underline"
										href="#{item.id}">{item.text}</a
									>
								</li>
							{/each}
						</ol>
					</nav>
				</aside>
			{/if}

			<article class="min-w-0" lang={locale}>
				<RulesBody blocks={data.blocks} />

				{#if data.versions.length > 0}
					<div class="mt-10 print:hidden" id="rules-changelog">
						<h2 class="text-text text-lg">{t('account.rules.changelog')}</h2>
						<Accordion type="single" class="mt-2">
							{#each data.versions as v (v.version)}
								<AccordionItem value={v.version}>
									<AccordionTrigger class="min-h-11">
										{v.version}
										{#if v.material}<Badge variant="outline" class="ml-2">
												{t('account.rules.material')}
											</Badge>{/if}
										<span class="text-text-muted ml-2 text-sm font-normal">
											{formatDateIct(v.effectiveAt, locale)}
										</span>
									</AccordionTrigger>
									<AccordionContent>
										<p class="text-text-muted">
											{v.changelog || t('account.rules.noChangelog')}
										</p>
										{#if v.version !== data.selected.version}
											<a
												class="text-text underline"
												href={localized(`/rules?v=${v.version}`)}
											>
												{t('account.rules.view')}
											</a>
										{/if}
									</AccordionContent>
								</AccordionItem>
							{/each}
						</Accordion>
					</div>
				{/if}
			</article>
		</div>
	{/if}
</section>

<style>
	@media print {
		:global(header),
		:global(footer),
		:global(nav[aria-label]:not([aria-label='print'])) {
			display: none !important;
		}
		:global(body) {
			background: #fff !important;
			color: #000 !important;
		}
		:global(.rules-body p),
		:global(.rules-body li),
		:global(.rules-body blockquote) {
			color: #000 !important;
		}
	}
</style>
