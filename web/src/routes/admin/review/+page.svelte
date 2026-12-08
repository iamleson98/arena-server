<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import AdminTime from '#lib/components/admin-season/AdminTime.svelte';
	import StateChip from '#lib/components/admin-season/StateChip.svelte';
	import { adminHref } from '#lib/features/admin/format.js';
	import { SEASON_STATUS_KEYS, SEASON_STATUS_TONE } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t, locale } = useI18n();
</script>

<svelte:head><title>{t('adminseason.review.index.title')}</title></svelte:head>

<PageHeader
	title={t('adminseason.review.index.title')}
	description={t('adminseason.review.index.intro')}
/>

{#if data.seasons.length === 0}
	<EmptyNote text={t('adminseason.seasons.empty')} />
{:else}
	<ul class="grid gap-3" data-testid="review-seasons">
		{#each data.seasons as row (row.id)}
			<li
				class="bg-surface border-border flex flex-wrap items-center justify-between gap-3 rounded-(--radius-card) border p-4"
			>
				<div>
					<p class="text-text font-medium">{row.name}</p>
					{#if row.reviewEndsAt !== null}
						<p class="text-text-muted text-sm">
							{t('adminseason.review.index.window')}: <AdminTime
								at={row.reviewEndsAt}
							/>
						</p>
					{/if}
				</div>
				<div class="flex items-center gap-3">
					<StateChip
						status={row.status}
						keys={SEASON_STATUS_KEYS}
						tones={SEASON_STATUS_TONE}
					/>
					<!-- evidence: a full page load (a client navigation could not ask for the step-up), no prefetch -->
					<a
						class="text-primary text-sm underline"
						href={adminHref(`/admin/review/${row.id}`, locale)}
						data-sveltekit-reload
						data-sveltekit-preload-data="off"
						data-testid="review-link"
					>
						{t('adminseason.review.index.open')}
					</a>
				</div>
			</li>
		{/each}
	</ul>
{/if}
