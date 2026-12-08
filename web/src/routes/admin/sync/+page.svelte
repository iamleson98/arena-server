<script lang="ts">
	import AdminActionForm from '#lib/components/admin/AdminActionForm.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import RefreshButton from '#lib/components/admin/RefreshButton.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import ActionDialog from '#lib/components/admin-season/ActionDialog.svelte';
	import { jobState, tokenState } from '#lib/features/admin/dashboard/model.js';
	import { actionUrl, formatIct, spanOf } from '#lib/features/admin/format.js';
	import { useWide } from '#lib/features/admin/wide.svelte.js';
	import { formatInt } from '#lib/features/format.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiDataTable, renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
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
	const token = $derived(tokenState(health.organizerToken));
	const paused = $derived(
		health.lanePausedUntil !== null && health.lanePausedUntil > data.serverNow
	);
	const names = $derived(new Map(data.reconciliation.map((r) => [r.tournamentId, r.name])));
	const nameOf = (id: string) => names.get(id) ?? id;
	const lastError = (job: Job) => job.lastError?.message ?? null;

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
			<dt class="text-text-muted">{t('admin.sync.token')}</dt>
			<dd>
				<StatusPill tone={token.tone} testid="token-status">{t(token.label)}</StatusPill>
			</dd>
			<dt class="text-text-muted">{t('admin.sync.lane')}</dt>
			<dd>
				{#if paused && health.lanePausedUntil}
					<StatusPill tone="warn"
						>{t('admin.sync.lanePaused', {
							time: formatIct(health.lanePausedUntil, locale)
						})}</StatusPill
					>
				{:else}
					<StatusPill tone="ok">{t('admin.sync.laneOpen')}</StatusPill>
				{/if}
			</dd>
			<dt class="text-text-muted">{t('admin.sync.backlog')}</dt>
			<dd class="tabular-nums">{formatInt(health.gamesBacklog, locale)}</dd>
			<dt class="text-text-muted">{t('admin.sync.oldestUnfinalized')}</dt>
			<dd>
				{health.oldestUnfinalizedAgeMs === null ? '-' : span(health.oldestUnfinalizedAgeMs)}
			</dd>
		</dl>
		<p class="text-text-muted mt-3 text-xs">{t('admin.sync.noRunNow')}</p>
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
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>

	<Panel title={t('admin.sync.finalize.title')} testid="sync-finalize">
		{#if health.blockedFinalizations.length === 0 && health.failingFinalizations.length === 0}
			<EmptyNote text={t('admin.sync.finalize.none')} />
		{/if}
		{#if health.blockedFinalizations.length > 0}
			<ul class="grid gap-3">
				{#each health.blockedFinalizations as blocked (blocked.tournamentId)}
					<li
						class="border-warn/50 grid gap-2 rounded-xl border p-3 text-sm"
						data-testid="blocked-row"
					>
						<div class="flex flex-wrap items-center justify-between gap-2">
							<b class="text-text">{nameOf(blocked.tournamentId)}</b>
							<StatusPill tone="warn">{t('admin.sync.finalize.blocked')}</StatusPill>
						</div>
						<p class="text-text-muted">
							{blocked.reason === 'short_count'
								? t('admin.sync.finalize.shortCount', {
										got: blocked.got ?? 0,
										expected: blocked.expected ?? 0
									})
								: t('admin.sync.finalize.notFound')}
							· {formatIct(blocked.at, locale)}
						</p>
						{#if blocked.got !== null}
							<div>
								<ActionDialog
									action="accept"
									triggerLabel={t('admin.sync.finalize.accept')}
									title={t('admin.sync.finalize.acceptTitle', {
										name: nameOf(blocked.tournamentId)
									})}
									description={t('admin.sync.finalize.acceptBody', {
										got: blocked.got
									})}
									confirmLabel={t('admin.sync.finalize.accept')}
									fields={{ reason: true, code: true }}
									hidden={{ tournamentId: blocked.tournamentId }}
									destructive={false}
									testid="accept-blocked"
								/>
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
		{#if health.failingFinalizations.length > 0}
			<ul class="mt-3 grid gap-2 text-sm">
				{#each health.failingFinalizations as failing (failing.tournamentId)}
					<li class="flex flex-wrap items-baseline justify-between gap-2">
						<span class="text-text">{nameOf(failing.tournamentId)}</span>
						<span class="text-text-muted text-xs">
							{t('admin.sync.finalize.attempts', { n: failing.attempts })}
							{#if failing.lastError}
								· {failing.lastError.slice(0, 200)}{/if}
						</span>
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>

	<Panel title={t('admin.sync.recon.title')} testid="sync-recon">
		<p class="text-text-muted mb-3 text-sm">{t('admin.sync.recon.hint')}</p>
		{#if data.reconciliation.length === 0}
			<EmptyNote text={t('admin.sync.recon.empty')} />
		{:else}
			<ul class="divide-border divide-y">
				{#each data.reconciliation as row (row.tournamentId)}
					<li
						class="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm"
						data-testid="recon-row"
					>
						<div class="min-w-0">
							<b class="text-text block truncate">{row.name}</b>
							<span class="text-text-muted text-xs">
								{t('admin.sync.recon.rows', {
									total: row.resultRows,
									final: row.finalRows
								})}
								· {when(row.lastFinalSyncAt)}
							</span>
							{#if row.issues.length > 0}
								<span class="mt-1 flex flex-wrap gap-1.5">
									{#each row.issues as issue (issue)}
										<StatusPill tone="warn"
											>{t(
												`admin.sync.issue.${issue}` as TranslationKey
											)}</StatusPill
										>
									{/each}
								</span>
							{/if}
						</div>
						<AdminActionForm
							action={actionUrl('resync', locale)}
							successText={t('admin.sync.recon.queued')}
						>
							{#snippet children({ busy })}
								<input type="hidden" name="tournamentId" value={row.tournamentId} />
								<SuiButton
									type="submit"
									size="sm"
									variant="outline"
									loading={busy}
									data-testid="resync"
								>
									{t('admin.sync.recon.resync')}
								</SuiButton>
							{/snippet}
						</AdminActionForm>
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
