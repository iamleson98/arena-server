<script lang="ts">
	import AdminActionForm from '#lib/components/admin/AdminActionForm.svelte';
	import ConfirmAction from '#lib/components/admin/ConfirmAction.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import RefreshButton from '#lib/components/admin/RefreshButton.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import { jobState } from '#lib/features/admin/dashboard/model.js';
	import { actionUrl, formatIct, spanOf } from '#lib/features/admin/format.js';
	import { useWide } from '#lib/features/admin/wide.svelte.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiDataTable, renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const { t, locale } = useI18n();
	const wide = useWide();

	type Job = PageProps['data']['health']['jobs'][number];
	const col = suiColumn<Job>();

	const span = (ms: number) => {
		const s = spanOf(ms);
		return t(`admin.unit.${s.unit}` as TranslationKey, { n: s.value });
	};
	const when = (ms: number | null) =>
		ms === null ? t('admin.sync.never') : formatIct(ms, locale);
	const health = $derived(data.health);
	const feed = $derived(data.feed);
	const lastError = (job: Job) => job.lastError?.message ?? null;
	const reanchored = $derived(form && 'reanchor' in form ? form.reanchor : null);

	const columns = [
		col.display({
			id: 'job',
			header: t('admin.sync.col.job'),
			enableSorting: false,
			cell: ({ row }) => renderSnippet(jobCell, row.original)
		}),
		col.display({
			id: 'state',
			header: t('admin.sync.col.state'),
			enableSorting: false,
			meta: { width: 110 },
			cell: ({ row }) => renderSnippet(stateCell, row.original)
		}),
		col.display({
			id: 'last',
			header: t('admin.sync.col.lastSuccess'),
			enableSorting: false,
			cell: ({ row }) => when(row.original.lastSuccessAt)
		}),
		col.display({
			id: 'lag',
			header: t('admin.sync.col.lag'),
			enableSorting: false,
			meta: { align: 'right', width: 90 },
			cell: ({ row }) => (row.original.lagMs === null ? '-' : span(row.original.lagMs))
		}),
		col.display({
			id: 'cadence',
			header: t('admin.sync.col.cadence'),
			enableSorting: false,
			meta: { align: 'right', width: 90 },
			cell: ({ row }) => span(row.original.cadenceMs)
		}),
		col.display({
			id: 'error',
			header: t('admin.sync.col.error'),
			enableSorting: false,
			cell: ({ row }) => renderSnippet(errorCell, row.original)
		}),
		col.display({
			id: 'run',
			header: '',
			enableSorting: false,
			meta: { width: 130 },
			cell: ({ row }) => renderSnippet(runNow, row.original)
		})
	];
</script>

<svelte:head><title>{t('admin.nav.sync')} - {t('admin.shell.title')}</title></svelte:head>

{#snippet jobCell(job: Job)}
	<code class="text-text">{job.name}</code>
{/snippet}
{#snippet stateCell(job: Job)}
	{@const state = jobState(job)}
	<StatusPill tone={state.tone} testid="job-{job.name}">{t(state.label)}</StatusPill>
{/snippet}
{#snippet runNow(job: Job)}
	{#if job.enabled}
		<AdminActionForm
			action={actionUrl('runNow', locale)}
			successText={t('admin.sync.runNow.done', { job: job.name })}
		>
			{#snippet children({ busy })}
				<input type="hidden" name="job" value={job.name} />
				<SuiButton
					type="submit"
					variant="outline"
					size="sm"
					loading={busy}
					data-testid="run-now-{job.name}">{t('admin.sync.runNow')}</SuiButton
				>
			{/snippet}
		</AdminActionForm>
	{/if}
{/snippet}
{#snippet errorCell(job: Job)}
	{#if lastError(job)}
		<span class="text-danger text-xs break-words">{lastError(job)}</span>
		<small class="text-text-muted block text-xs">{when(job.lastError?.at ?? null)}</small>
	{:else}
		<span class="text-text-muted">-</span>
	{/if}
{/snippet}

<PageHeader title={t('admin.nav.sync')} description={t('admin.sync.intro')}>
	{#snippet actions()}<RefreshButton />{/snippet}
</PageHeader>

<div class="grid grid-cols-[minmax(0,1fr)] gap-4">
	<Panel title={t('admin.sync.status.title')} testid="sync-status">
		<dl class="grid grid-cols-[auto_1fr] items-center gap-x-6 gap-y-2 text-sm sm:max-w-xl">
			<dt class="text-text-muted">{t('admin.sync.engine')}</dt>
			<dd>{health.sync.message}</dd>
		</dl>
	</Panel>

	<Panel title={t('admin.sync.feed.title')} testid="sync-feed">
		{#if feed.job === null}
			<p class="text-text-muted mb-3 text-sm">{t('admin.sync.feed.unregistered')}</p>
		{/if}
		<dl class="grid grid-cols-[auto_1fr] items-center gap-x-6 gap-y-2 text-sm sm:max-w-xl">
			<dt class="text-text-muted">{t('admin.sync.feed.seq')}</dt>
			<dd class="tabular-nums" data-testid="feed-seq">
				{feed.seq ?? t('admin.sync.feed.none')}
			</dd>
			<dt class="text-text-muted">{t('admin.sync.feed.head')}</dt>
			<dd><code>{feed.head ?? t('admin.sync.feed.none')}</code></dd>
			<dt class="text-text-muted">{t('admin.sync.feed.lag')}</dt>
			<dd data-testid="feed-lag">
				{feed.job?.lagMs == null ? t('admin.sync.never') : span(feed.job.lagMs)}
			</dd>
			{#if feed.job}
				{@const state = jobState(feed.job)}
				<dt class="text-text-muted">{t('admin.sync.col.state')}</dt>
				<dd><StatusPill tone={state.tone}>{t(state.label)}</StatusPill></dd>
			{/if}
		</dl>
		{#if feed.job?.lastError}
			<p class="text-danger mt-3 text-xs break-words">{feed.job.lastError.message}</p>
		{/if}
		{#if reanchored}
			<p class="text-success mt-3 text-sm" role="status" data-testid="reanchor-done">
				{t('admin.sync.reanchor.done', reanchored)}
			</p>
		{/if}
		{#if data.fenceBroken}
			<div class="border-danger mt-4 grid gap-2 rounded-xl border p-3" data-testid="reanchor">
				<h3 class="text-text text-sm font-semibold">{t('admin.sync.reanchor.title')}</h3>
				<p class="text-text-muted text-sm">{t('admin.sync.reanchor.intro')}</p>
				<div>
					<ConfirmAction
						action="reanchor"
						triggerLabel={t('admin.sync.reanchor.button')}
						title={t('admin.sync.reanchor.confirmTitle')}
						description={t('admin.sync.reanchor.body', { seq: feed.seq ?? 0 })}
						confirmLabel={t('admin.sync.reanchor.confirm')}
						testid="reanchor-feed"
					/>
				</div>
			</div>
		{/if}
		{#if feed.job}
			<div class="mt-3">{@render runNow(feed.job)}</div>
		{/if}
		<h3 class="text-text mt-4 mb-2 text-sm font-semibold" data-testid="feed-rejects">
			{t('admin.sync.feed.rejects', { n: feed.rejectCount })}
		</h3>
		{#if feed.rejects.length === 0}
			<EmptyNote text={t('admin.sync.feed.noRejects')} />
		{:else}
			<ul class="divide-border divide-y text-sm">
				{#each feed.rejects as reject (reject.id)}
					<li class="grid gap-0.5 py-2" data-testid="feed-reject">
						<span class="text-text-muted text-xs">
							{t('admin.sync.feed.reject', {
								seq: reject.seq ?? '-',
								game: reject.gameId ?? '-'
							})} · {formatIct(reject.at, locale)}
						</span>
						<span class="text-danger text-xs break-words">{reject.reason}</span>
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>

	<Panel title={t('admin.sync.jobs.title')} testid="sync-jobs">
		{#if health.jobs.length === 0}
			<EmptyNote text={t('admin.sync.noJobs')} />
		{:else if wide.current}
			<SuiDataTable
				data={health.jobs}
				{columns}
				rowId={(job) => job.name}
				pagination="none"
				virtual={false}
				maxHeight={4000}
				size="md"
				emptyText={t('admin.sync.noJobs')}
			/>
		{:else}
			<ul class="grid gap-3">
				{#each health.jobs as job (job.name)}
					{@const state = jobState(job)}
					<li class="border-border grid gap-1 rounded-xl border p-3 text-sm">
						<div class="flex items-center justify-between gap-2">
							<code class="text-text">{job.name}</code>
							<StatusPill tone={state.tone}>{t(state.label)}</StatusPill>
						</div>
						<p class="text-text-muted text-xs">
							{t('admin.sync.col.lastSuccess')}: {when(job.lastSuccessAt)}
							{#if job.lagMs !== null}({span(job.lagMs)}){/if}
						</p>
						<p class="text-text-muted text-xs">
							{t('admin.sync.col.cadence')}: {span(job.cadenceMs)}
						</p>
						{#if lastError(job)}<p class="text-danger text-xs break-words">
								{lastError(job)}
							</p>{/if}
						{@render runNow(job)}
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>

	<Panel title={t('admin.sync.runs.title')} testid="sync-runs">
		{#if data.recentRuns.length === 0}
			<EmptyNote text={t('admin.sync.runs.empty')} />
		{:else}
			<ul class="divide-border divide-y text-sm">
				{#each data.recentRuns as run (run.id)}
					<li class="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5">
						<span><code class="text-text">{run.jobName}</code> · {run.status}</span>
						<span class="text-text-muted text-xs">
							{formatIct(run.startedAt, locale)} · {t('admin.sync.runs.items', {
								n: run.items,
								failed: run.failedItems
							})}
							{#if run.error}
								· {run.error.slice(0, 120)}{/if}
						</span>
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>

	<Panel title={t('admin.sync.outbox.title')} testid="sync-outbox">
		{#if data.queue.length === 0}
			<EmptyNote text={t('admin.sync.outbox.empty')} />
		{:else}
			<ul class="divide-border divide-y text-sm">
				{#each data.queue as row (row.id)}
					<li class="grid gap-0.5 py-2" data-testid="outbox-row">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<code class="text-text">{row.kind}</code>
							<StatusPill tone={row.status === 'failed' ? 'bad' : 'muted'}>
								{row.status === 'failed'
									? t('admin.sync.outbox.failed')
									: t('admin.sync.outbox.pending')}
							</StatusPill>
						</div>
						<span class="text-text-muted text-xs">
							{t('admin.sync.outbox.meta', {
								attempts: row.attempts,
								next: formatIct(row.nextAttemptAt, locale)
							})}
						</span>
						{#if row.lastError}<span class="text-danger text-xs break-words"
								>{row.lastError}</span
							>{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>
</div>
