<script lang="ts">
	import { page } from '$app/state';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import SponsorForm, { type SavedLogo } from '#lib/components/admin/SponsorForm.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import { clickRate, statusView } from '#lib/features/admin/sponsors/model.js';
	import { formatInt } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const { t, locale } = useI18n();

	let saved = $state<{ logo: SavedLogo | null } | null>(null);
	const createdNow = $derived(page.url.searchParams.get('saved') === 'created');
	const sponsor = $derived(data.sponsor);
	const view = $derived(statusView(sponsor.status));
	const rate = $derived(clickRate(sponsor.totals.clicks, sponsor.totals.impressions));
</script>

<svelte:head><title>{sponsor.name} - {t('admin.nav.sponsors')}</title></svelte:head>

<a class="text-primary mb-2 inline-block text-sm" href={adminHref('/admin/sponsors', locale)}>
	{t('admin.sponsors.back')}
</a>
<PageHeader title={sponsor.name} description={sponsor.displayHost}>
	{#snippet actions()}<StatusPill tone={view.tone}>{t(view.label)}</StatusPill>{/snippet}
</PageHeader>

{#if saved || createdNow}
	<p class="text-success mb-4 text-sm font-semibold" role="status" data-testid="saved">
		{createdNow && !saved ? t('admin.sponsors.created') : t('admin.sponsors.saved')}
		{#if saved?.logo}
			{t('admin.sponsors.logo.reencoded', {
				ext: saved.logo.ext.toUpperCase(),
				w: saved.logo.width,
				h: saved.logo.height
			})}
		{/if}
	</p>
{/if}

<div class="grid gap-6">
	<SponsorForm {sponsor} actionName="save" onsaved={(result) => (saved = result)} />

	<Panel title={t('admin.sponsors.stats.title')} testid="sponsor-stats">
		<p class="text-text text-sm tabular-nums">
			{t('admin.sponsors.stats.totals', {
				clicks: formatInt(sponsor.totals.clicks, locale),
				views: formatInt(sponsor.totals.impressions, locale)
			})}
			{#if rate !== null}<span class="text-text-muted"> ({rate}%)</span>{/if}
		</p>
		{#if sponsor.daily.length === 0}
			<p class="text-text-muted mt-2 text-sm">{t('admin.sponsors.stats.none')}</p>
		{:else}
			<table class="mt-3 w-full max-w-md text-sm">
				<caption class="sr-only">{t('admin.sponsors.stats.caption')}</caption>
				<thead>
					<tr class="text-text-muted text-left text-xs">
						<th scope="col" class="py-1 font-semibold"
							>{t('admin.sponsors.stats.day')}</th
						>
						<th scope="col" class="py-1 text-right font-semibold"
							>{t('admin.sponsors.stats.clicks')}</th
						>
						<th scope="col" class="py-1 text-right font-semibold"
							>{t('admin.sponsors.stats.views')}</th
						>
					</tr>
				</thead>
				<tbody>
					{#each [...sponsor.daily].reverse() as day (day.day)}
						<tr class="border-border border-t">
							<td class="py-1">{day.day}</td>
							<td class="py-1 text-right tabular-nums"
								>{formatInt(day.clicks, locale)}</td
							>
							<td class="py-1 text-right tabular-nums"
								>{formatInt(day.impressions, locale)}</td
							>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}
		<p class="text-text-muted mt-3 text-xs">{t('admin.sponsors.viewsNote')}</p>
	</Panel>
</div>
