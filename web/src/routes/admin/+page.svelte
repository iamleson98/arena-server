<script lang="ts">
	import AlertTriangleIcon from '@lucide/svelte/icons/triangle-alert';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import RefreshButton from '#lib/components/admin/RefreshButton.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import { counters, jobState, tokenState } from '#lib/features/admin/dashboard/model.js';
	import { adminHref, formatIct, spanOf } from '#lib/features/admin/format.js';
	import { formatInt } from '#lib/features/format.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const { t, locale } = useI18n();

	const tiles = $derived(counters(data.counts));
	const token = $derived(tokenState(data.sync.tokenStatus));
	const span = (ms: number) => {
		const s = spanOf(ms);
		return t(`admin.unit.${s.unit}` as TranslationKey, { n: s.value });
	};
	const QUICK: { path: string; label: TranslationKey }[] = [
		{ path: '/admin/seasons', label: 'admin.nav.seasons' },
		{ path: '/admin/participants', label: 'admin.nav.participants' },
		{ path: '/admin/sponsors/new', label: 'admin.dash.quick.sponsor' },
		{ path: '/admin/announcements', label: 'admin.dash.quick.announce' },
		{ path: '/admin/sync', label: 'admin.nav.sync' }
	];
</script>

<svelte:head><title>{t('admin.nav.dashboard')} - {t('admin.shell.title')}</title></svelte:head>

<PageHeader title={t('admin.nav.dashboard')} description={t('admin.dash.intro')}>
	{#snippet actions()}<RefreshButton />{/snippet}
</PageHeader>

<div class="grid grid-cols-[minmax(0,1fr)] gap-4">
	<ul class="grid grid-cols-2 gap-3 md:grid-cols-5" data-testid="dash-counters">
		{#each tiles as tile (tile.key)}
			<li>
				<a
					href={adminHref(tile.href, locale)}
					class="bg-surface border-border hover:border-primary flex min-h-24 flex-col justify-between rounded-(--radius-card) border p-3.5 no-underline transition-colors"
					data-testid="counter-{tile.key}"
					data-sveltekit-reload
				>
					<span class="text-text-muted text-xs font-semibold">{t(tile.label)}</span>
					<span
						class="flex items-center gap-1.5 text-3xl font-extrabold tabular-nums {tile.attention
							? 'text-warn'
							: 'text-text'}"
					>
						{formatInt(tile.value, locale)}
						{#if tile.attention}<AlertTriangleIcon
								class="size-4"
								aria-hidden="true"
							/>{/if}
					</span>
				</a>
			</li>
		{/each}
	</ul>

	<div class="grid gap-4 lg:grid-cols-2">
		<Panel title={t('admin.dash.sync.title')} testid="dash-sync">
			{#snippet actions()}
				<a class="text-primary text-sm" href={adminHref('/admin/sync', locale)}
					>{t('admin.dash.sync.more')}</a
				>
			{/snippet}
			<dl class="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
				<dt class="text-text-muted">{t('admin.sync.engine')}</dt>
				<dd>{data.sync.message}</dd>
				<dt class="text-text-muted">{t('admin.sync.token')}</dt>
				<dd><StatusPill tone={token.tone}>{t(token.label)}</StatusPill></dd>
				<dt class="text-text-muted">{t('admin.sync.lane')}</dt>
				<dd>
					{#if data.sync.lanePausedUntil && data.sync.lanePausedUntil > data.serverNow}
						<StatusPill tone="warn">
							{t('admin.sync.lanePaused', {
								time: formatIct(data.sync.lanePausedUntil, locale)
							})}
						</StatusPill>
					{:else}
						<StatusPill tone="ok">{t('admin.sync.laneOpen')}</StatusPill>
					{/if}
				</dd>
			</dl>
			{#if data.sync.jobs.length === 0}
				<EmptyNote text={t('admin.sync.noJobs')} />
			{:else}
				<ul class="mt-3 grid gap-1.5" data-testid="dash-jobs">
					{#each data.sync.jobs as job (job.name)}
						{@const state = jobState(job)}
						<li class="flex flex-wrap items-center justify-between gap-2 text-sm">
							<code class="text-text">{job.name}</code>
							<span class="flex items-center gap-2">
								<span class="text-text-muted text-xs">
									{job.lagMs === null
										? t('admin.sync.never')
										: t('admin.sync.ago', { span: span(job.lagMs) })}
								</span>
								<StatusPill tone={state.tone}>{t(state.label)}</StatusPill>
							</span>
						</li>
					{/each}
				</ul>
			{/if}
			{#if data.sync.blockedTournaments.length + data.sync.finalizeFailures.length > 0}
				<p class="text-warn mt-3 text-sm font-semibold" role="status">
					{t('admin.dash.sync.attention', {
						n: data.sync.blockedTournaments.length + data.sync.finalizeFailures.length
					})}
				</p>
			{/if}
		</Panel>

		<Panel title={t('admin.dash.seasons.title')} testid="dash-seasons">
			{#if data.seasons.length === 0}
				<EmptyNote text={t('admin.dash.seasons.empty')}>
					<SuiButton href={adminHref('/admin/seasons', locale)} size="sm">
						{t('admin.nav.seasons')}
					</SuiButton>
				</EmptyNote>
			{:else}
				<ul class="grid gap-4">
					{#each data.seasons as season (season.id)}
						<li class="grid gap-1.5 text-sm" data-testid="dash-season">
							<div class="flex flex-wrap items-center gap-2">
								<b class="text-text">{season.name}</b>
								<StatusPill tone="ok"
									>{t(
										`admin.dash.status.${season.status}` as TranslationKey
									)}</StatusPill
								>
							</div>
							<p class="text-text-muted">
								{t('admin.dash.seasons.counts', {
									participants: formatInt(
										Object.values(season.participants).reduce(
											(a, b) => a + b,
											0
										),
										locale
									),
									tournaments: formatInt(
										Object.values(season.tournaments).reduce(
											(a, b) => a + b,
											0
										),
										locale
									)
								})}
							</p>
							{#each season.nextTransitions.slice(0, 2) as step (step.to)}
								<p class="text-text-muted">
									{t(
										step.automatic
											? 'admin.dash.seasons.nextAuto'
											: 'admin.dash.seasons.nextManual',
										{
											to: t(`admin.dash.status.${step.to}` as TranslationKey),
											time: formatIct(step.at, locale)
										}
									)}
								</p>
							{/each}
							{#if season.freshness.staleProfiles > 0}
								<p class="text-warn">
									{t('admin.dash.seasons.staleProfiles', {
										n: season.freshness.staleProfiles
									})}
								</p>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</Panel>
	</div>

	<div class="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
		<Panel title={t('admin.dash.audit.title')} testid="dash-audit">
			{#snippet actions()}
				<a
					class="text-primary text-sm"
					href={adminHref('/admin/audit', locale)}
					data-sveltekit-reload
				>
					{t('admin.dash.audit.more')}
				</a>
			{/snippet}
			{#if data.recentAudit.length === 0}
				<EmptyNote text={t('admin.audit.empty')} />
			{:else}
				<ul class="divide-border divide-y text-sm">
					{#each data.recentAudit as row (row.seq)}
						<li
							class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-2"
						>
							<span class="min-w-0">
								<code class="text-text">{row.action}</code>
								{#if row.target}<span class="text-text-muted">
										· {row.target}</span
									>{/if}
							</span>
							<span class="text-text-muted text-xs"
								>{row.actor} · {formatIct(row.at, locale)}</span
							>
						</li>
					{/each}
				</ul>
			{/if}
		</Panel>

		<Panel title={t('admin.dash.quick.title')}>
			<ul class="grid gap-2">
				{#each QUICK as link (link.path)}
					<li>
						<SuiButton href={adminHref(link.path, locale)} variant="outline" fullWidth>
							{t(link.label)}
						</SuiButton>
					</li>
				{/each}
			</ul>
		</Panel>
	</div>
</div>
