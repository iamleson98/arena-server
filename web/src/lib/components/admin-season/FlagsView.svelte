<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import {
		pageHref,
		FLAG_STATUS_KEYS,
		FLAG_STATUS_TONE
	} from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { AdminFlagReportsModel, FlagReportRow } from '#lib/server/portal/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import ActionDialog from './ActionDialog.svelte';
	import AdminTime from './AdminTime.svelte';
	import Pager from './Pager.svelte';
	import StateChip from './StateChip.svelte';

	// Flag reports: what the sync opened when Lichess marked an account. The reports are OURS to
	// close (confirm keeps the exclusion, dismiss calls it a false positive); Lichess's own marks on
	// the account are shown beside them and stay binding whatever is decided here.
	let {
		model,
		status,
		seasonId
	}: { model: AdminFlagReportsModel; status: string; seasonId: string } = $props();
	const { t, locale } = useI18n();

	let target = $state<FlagReportRow | null>(null);
	let confirmOpen = $state(false);
	let dismissOpen = $state(false);
	let notice = $state('');

	const href = (page: number) =>
		pageHref(
			'/admin/flags',
			{ status, season: seasonId, page: page === 1 ? '' : page },
			locale
		);
	const marks = (row: FlagReportRow) =>
		[
			row.disabled ? t('adminseason.flag.disabled') : '',
			row.tosViolation ? t('adminseason.flag.tosViolation') : ''
		]
			.filter(Boolean)
			.join(', ');
</script>

<p
	class="bg-surface-2 text-text-muted mb-4 max-w-[75ch] rounded-2xl p-3 text-sm"
	data-testid="flags-binding"
>
	{t('adminseason.flags.binding')}
</p>
{#if notice}
	<p class="text-success mb-3 text-sm" role="status" data-testid="flags-notice">{notice}</p>
{/if}

{#if model.rows.length === 0}
	<EmptyNote text={t('adminseason.flags.empty')} />
{:else}
	<ul class="grid gap-3" data-testid="flags-list">
		{#each model.rows as row (row.id)}
			<li
				class="bg-surface border-border rounded-(--radius-card) border p-4"
				style="box-shadow: var(--shadow-card)"
				data-testid="flag"
			>
				<div class="flex flex-wrap items-start justify-between gap-2">
					<div>
						<h2 class="text-text text-base">{row.username}</h2>
						<p class="text-text-muted text-sm">
							{t('adminseason.flags.opened')}: <AdminTime at={row.createdAt} /> · {row.createdBy}
						</p>
					</div>
					<StateChip
						status={row.status}
						keys={FLAG_STATUS_KEYS}
						tones={FLAG_STATUS_TONE}
					/>
				</div>
				<p class="text-text mt-2 text-sm break-words">{row.note}</p>
				<p class="mt-2 text-sm">
					<span class="text-text-muted">{t('adminseason.flags.lichessMarks')}:</span>
					<span class={marks(row) ? 'text-danger font-medium' : 'text-text-muted'}>
						{marks(row) || t('adminseason.none')}
					</span>
				</p>
				{#if row.status === 'open'}
					<div class="mt-3 flex flex-wrap gap-2">
						<SuiButton
							variant="outline"
							onclick={() => {
								target = row;
								confirmOpen = true;
							}}
							data-testid="flag-confirm"
						>
							{t('adminseason.flags.confirm')}
						</SuiButton>
						<SuiButton
							variant="outline"
							onclick={() => {
								target = row;
								dismissOpen = true;
							}}
							data-testid="flag-dismiss"
						>
							{t('adminseason.flags.dismiss')}
						</SuiButton>
					</div>
				{/if}
			</li>
		{/each}
	</ul>
	<Pager
		page={model.paging.page}
		pageSize={model.paging.pageSize}
		total={model.paging.total}
		{href}
	/>
{/if}

<ActionDialog
	action="confirm"
	bind:open={confirmOpen}
	destructive={false}
	title={t('adminseason.flags.confirm.title', { name: target?.username ?? '' })}
	description={t('adminseason.flags.confirm.body')}
	confirmLabel={t('adminseason.flags.confirm')}
	hidden={{ reportId: target?.id ?? '' }}
	testid="flag-confirm-form"
	onsuccess={() => {
		notice = t('adminseason.flags.confirmed');
	}}
/>
<ActionDialog
	action="dismiss"
	bind:open={dismissOpen}
	destructive={false}
	title={t('adminseason.flags.dismiss.title', { name: target?.username ?? '' })}
	description={t('adminseason.flags.dismiss.body')}
	confirmLabel={t('adminseason.flags.dismiss')}
	hidden={{ reportId: target?.id ?? '' }}
	testid="flag-dismiss-form"
	onsuccess={() => {
		notice = t('adminseason.flags.dismissed');
	}}
/>
