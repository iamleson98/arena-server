<script lang="ts">
	import Panel from '#lib/components/admin/Panel.svelte';
	import {
		SEASON_STATUS_KEYS,
		SEASON_STATUS_TONE,
		statusLabel,
		PARTICIPANT_STATUS_KEYS
	} from '#lib/features/admin/seasons/common.js';
	import { adminHref } from '#lib/features/admin/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { SeasonOverview } from '#lib/server/seasons/index.js';
	import AdminTime from './AdminTime.svelte';
	import StateChip from './StateChip.svelte';

	// Where a season stands: its state, the people and tournaments in it, what happens next and
	// when, and how fresh the numbers are. Everything comes from the mirror.
	let { overview }: { overview: SeasonOverview } = $props();
	const { t, locale } = useI18n();
	const entries = (counts: Record<string, number>) => Object.entries(counts).sort();
</script>

<Panel title={t('adminseason.overview.title')} testid="overview">
	<div class="flex flex-wrap items-center gap-3">
		<StateChip status={overview.status} keys={SEASON_STATUS_KEYS} tones={SEASON_STATUS_TONE} />
		<a
			class="text-primary text-sm underline"
			href={adminHref(`/admin/review/${overview.id}`, locale)}
			data-sveltekit-reload
			data-sveltekit-preload-data="off"
		>
			{t('adminseason.overview.review')}
		</a>
	</div>

	<div class="mt-4 grid gap-5 md:grid-cols-2">
		<div>
			<h3 class="text-text text-sm font-semibold">{t('adminseason.overview.people')}</h3>
			<ul class="text-text-muted mt-1 grid gap-0.5 text-sm">
				{#each entries(overview.participants) as [status, count] (status)}
					<li class="tabular-nums">
						{statusLabel(t, PARTICIPANT_STATUS_KEYS, status)}:
						<span class="text-text">{count}</span>
					</li>
				{:else}
					<li>{t('adminseason.overview.none')}</li>
				{/each}
			</ul>
		</div>
		<div>
			<h3 class="text-text text-sm font-semibold">{t('adminseason.overview.tournaments')}</h3>
			<ul class="text-text-muted mt-1 grid gap-0.5 text-sm">
				{#each entries(overview.tournaments) as [status, count] (status)}
					<li class="tabular-nums">{status}: <span class="text-text">{count}</span></li>
				{:else}
					<li>{t('adminseason.overview.none')}</li>
				{/each}
			</ul>
		</div>
		<div>
			<h3 class="text-text text-sm font-semibold">{t('adminseason.overview.next')}</h3>
			<ul class="text-text-muted mt-1 grid gap-1 text-sm">
				{#each overview.nextTransitions as step (step.to)}
					<li>
						{statusLabel(t, SEASON_STATUS_KEYS, step.to)}:
						<AdminTime at={step.at} />
						<span class="text-xs">
							({step.automatic
								? t('adminseason.overview.auto')
								: t('adminseason.overview.manual')})
						</span>
					</li>
				{:else}
					<li>{t('adminseason.overview.done')}</li>
				{/each}
			</ul>
		</div>
		<div>
			<h3 class="text-text text-sm font-semibold">{t('adminseason.overview.fresh')}</h3>
			<ul class="text-text-muted mt-1 grid gap-1 text-sm">
				<li>
					{t('adminseason.overview.standings')}:
					{#if overview.freshness.standingsComputedAt === null}-{:else}<AdminTime
							at={overview.freshness.standingsComputedAt}
						/>{/if}
				</li>
				<li>
					{t('adminseason.overview.live')}:
					{#if overview.freshness.liveComputedAt === null}-{:else}<AdminTime
							at={overview.freshness.liveComputedAt}
						/>{/if}
				</li>
				<li class="tabular-nums">
					{t('adminseason.overview.staleProfiles')}:
					<span class={overview.freshness.staleProfiles > 0 ? 'text-warn' : 'text-text'}>
						{overview.freshness.staleProfiles}
					</span>
				</li>
			</ul>
		</div>
	</div>
	<p class="text-text-muted mt-4 text-sm tabular-nums">
		{t('adminseason.overview.open', {
			appeals: overview.openAppeals,
			flags: overview.openFlagReports
		})}
	</p>
</Panel>
