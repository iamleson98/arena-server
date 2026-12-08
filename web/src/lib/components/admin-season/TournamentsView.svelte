<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import AdminActionForm from '#lib/components/admin/AdminActionForm.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import { actionUrl } from '#lib/features/admin/format.js';
	import {
		INTENT_STATUS_KEYS,
		INTENT_STATUS_TONE,
		TOURNAMENT_STATUS_KEYS,
		lichessTournamentUrl,
		statusLabel
	} from '#lib/features/admin/seasons/common.js';
	import { PLAN_ERROR_KEYS, PENDING_KEYS } from '#lib/features/admin/seasons/plan.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { AdminTournamentRow, AdminTournamentsModel } from '#lib/server/portal/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import ActionDialog from './ActionDialog.svelte';
	import AdminTime from './AdminTime.svelte';
	import DataList from './DataList.svelte';
	import StateChip from './StateChip.svelte';

	// The season's tournaments as the mirror holds them, with the organizer's intent behind each
	// (planned, sent, confirmed or failed), the creations that never produced a tournament, and the
	// organizer actions: retry, terminate, refresh the allow-list.
	let {
		model,
		organizerReady,
		now
	}: { model: AdminTournamentsModel; organizerReady: boolean; now: number } = $props();
	const { t, locale } = useI18n();
	type Row = AdminTournamentRow;
	type Intent = AdminTournamentsModel['openIntents'][number];

	let terminating = $state<Row | null>(null);
	let terminateOpen = $state(false);
	let notice = $state('');

	const MANAGE_KEYS = {
		unknown_tournament: 'adminseason.manage.unknown_tournament',
		not_portal_tournament: 'adminseason.manage.not_portal_tournament',
		tournament_started: 'adminseason.manage.tournament_started',
		no_allow_list: 'adminseason.manage.no_allow_list',
		allow_list_empty: 'adminseason.manage.allow_list_empty',
		allow_list_too_long: 'adminseason.manage.allow_list_too_long',
		not_removed: 'adminseason.manage.not_removed',
		still_active: 'adminseason.manage.still_active',
		already_finished: 'adminseason.manage.already_finished'
	} as const;

	/** The sentence for an organizer answer (`{ status, detail }` from the action). */
	function said(data: unknown): string {
		const { result } = data as { result: { status: string; detail: string | null } };
		const detail = result.detail ?? '';
		switch (result.status) {
			case 'confirmed':
				return t('adminseason.notice.confirmed');
			case 'unchanged':
				return t('adminseason.notice.unchanged');
			case 'unavailable':
				return t('adminseason.err.sync_not_running');
			case 'pending':
				return t('adminseason.plan.result.pending', {
					reason: detail in PENDING_KEYS ? t(PENDING_KEYS[detail]!) : detail
				});
			case 'refused': {
				const why = detail
					.split(', ')
					.map((code) =>
						code in MANAGE_KEYS
							? t(MANAGE_KEYS[code as keyof typeof MANAGE_KEYS])
							: code in PLAN_ERROR_KEYS
								? t(PLAN_ERROR_KEYS[code]!)
								: code
					)
					.join('; ');
				return t('adminseason.plan.result.refused', { why });
			}
			default:
				return t('adminseason.plan.result.failed', { error: detail });
		}
	}
	const finish = (data: unknown) => {
		notice = said(data);
		void invalidateAll();
	};

	const upcoming = (row: Row) =>
		row.status === 'created' && row.startsAt > now && row.createdByPortal;
	const live = (row: Row) => row.status === 'created' || row.status === 'started';

	const col = suiColumn<Row>();
	const columns = [
		col.display({
			id: 'name',
			header: t('adminseason.tournaments.col.name'),
			cell: ({ row }) => renderSnippet(nameCell, row.original)
		}),
		col.display({
			id: 'starts',
			header: t('adminseason.tournaments.col.starts'),
			cell: ({ row }) => renderSnippet(startCell, row.original)
		}),
		col.display({
			id: 'status',
			header: t('adminseason.tournaments.col.status'),
			cell: ({ row }) => statusLabel(t, TOURNAMENT_STATUS_KEYS, row.original.status)
		}),
		col.display({
			id: 'intent',
			header: t('adminseason.tournaments.col.intent'),
			cell: ({ row }) => renderSnippet(intentCell, row.original)
		}),
		col.display({
			id: 'results',
			header: t('adminseason.tournaments.col.results'),
			meta: { align: 'right' },
			cell: ({ row }) => `${row.original.finalRows}/${row.original.resultRows}`
		}),
		col.display({
			id: 'actions',
			header: '',
			cell: ({ row }) => renderSnippet(actionCell, row.original)
		})
	];
</script>

{#snippet nameCell(row: Row)}
	<div class="grid gap-0.5">
		<span class="text-text font-medium">{row.name}</span>
		<span class="text-text-muted text-xs">
			{row.kind === 'swiss' ? t('adminseason.plan.swiss') : t('adminseason.plan.arena')} · {row.clock}
			{#if !row.createdByPortal}· {t('adminseason.tournaments.external')}{/if}
		</span>
		<a
			class="text-primary text-xs underline"
			href={lichessTournamentUrl(row.kind, row.lichessId)}
			target="_blank"
			rel="noopener noreferrer"
		>
			{t('adminseason.tournaments.lichess')}
		</a>
	</div>
{/snippet}
{#snippet startCell(row: Row)}<AdminTime at={row.startsAt} />{/snippet}
{#snippet intentCell(row: Row)}
	{#if row.intent}
		<div class="grid gap-1">
			<StateChip
				status={row.intent.status}
				keys={INTENT_STATUS_KEYS}
				tones={INTENT_STATUS_TONE}
			/>
			{#if row.intent.lastError}
				<span class="text-danger max-w-[28ch] text-xs break-words"
					>{row.intent.lastError}</span
				>
			{/if}
		</div>
	{:else}
		<span class="text-text-muted text-xs">{t('adminseason.tournaments.noIntent')}</span>
	{/if}
{/snippet}
{#snippet actionCell(row: Row)}
	<div class="flex flex-wrap gap-2">
		{#if upcoming(row)}
			<AdminActionForm action={actionUrl('refresh', locale)} onsuccess={finish}>
				{#snippet children({ busy })}
					<input type="hidden" name="lichessId" value={row.lichessId} />
					<SuiButton
						type="submit"
						variant="outline"
						size="sm"
						loading={busy}
						disabled={!organizerReady}
						data-testid="tournament-refresh"
					>
						{t('adminseason.tournaments.refresh')}
					</SuiButton>
				{/snippet}
			</AdminActionForm>
		{/if}
		{#if row.createdByPortal && live(row)}
			<SuiButton
				variant="outline"
				size="sm"
				color="error"
				disabled={!organizerReady}
				onclick={() => {
					terminating = row;
					terminateOpen = true;
				}}
				data-testid="tournament-terminate"
			>
				{t('adminseason.tournaments.terminate')}
			</SuiButton>
		{/if}
	</div>
{/snippet}

{#if !organizerReady}
	<p
		class="bg-surface-2 text-text-muted mb-4 rounded-2xl p-3 text-sm"
		data-testid="organizer-off"
	>
		{t('adminseason.err.sync_not_running')}
	</p>
{/if}
{#if notice}
	<p class="text-success mb-3 text-sm" role="status" data-testid="tournaments-notice">{notice}</p>
{/if}

{#if model.openIntents.length > 0}
	<Panel title={t('adminseason.tournaments.open.title')} class="mb-6" testid="open-intents">
		<p class="text-text-muted mb-3 max-w-[70ch] text-sm">
			{t('adminseason.tournaments.open.intro')}
		</p>
		<ul class="grid gap-3">
			{#each model.openIntents as intent (intent.id)}
				{@render intentRow(intent)}
			{/each}
		</ul>
	</Panel>
{/if}

{#snippet intentRow(intent: Intent)}
	<li
		class="border-border flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-3"
		data-testid="open-intent"
	>
		<div class="grid gap-1 text-sm">
			<div class="flex flex-wrap items-center gap-2">
				<StateChip
					status={intent.status}
					keys={INTENT_STATUS_KEYS}
					tones={INTENT_STATUS_TONE}
				/>
				<span class="text-text-muted">
					{intent.kind === 'create_swiss'
						? t('adminseason.plan.swiss')
						: t('adminseason.plan.arena')}
					· {t('adminseason.tournaments.attempts', { count: intent.attempts })}
				</span>
			</div>
			<span class="text-text-muted">
				{t('adminseason.tournaments.planned')}: <AdminTime at={intent.createdAt} />
			</span>
			{#if intent.lastError}<span class="text-danger break-words">{intent.lastError}</span
				>{/if}
		</div>
		<AdminActionForm action={actionUrl('retry', locale)} onsuccess={finish}>
			{#snippet children({ busy })}
				<input type="hidden" name="intentId" value={intent.id} />
				<SuiButton
					type="submit"
					variant="outline"
					loading={busy}
					disabled={!organizerReady}
					data-testid="intent-retry"
				>
					{t('adminseason.tournaments.retry')}
				</SuiButton>
			{/snippet}
		</AdminActionForm>
	</li>
{/snippet}

{#if model.tournaments.length === 0}
	<EmptyNote text={t('adminseason.tournaments.empty')} />
{:else}
	<div data-testid="tournaments-list">
		<DataList
			rows={model.tournaments}
			{columns}
			rowId={(row) => row.id}
			emptyText={t('adminseason.tournaments.empty')}
			label={t('adminseason.nav.tournaments')}
		>
			{#snippet card(row)}
				<div class="grid gap-3">
					<div class="flex items-start justify-between gap-2">
						{@render nameCell(row)}
						<span class="text-text-muted text-sm"
							>{statusLabel(t, TOURNAMENT_STATUS_KEYS, row.status)}</span
						>
					</div>
					<AdminTime at={row.startsAt} />
					{@render intentCell(row)}
					{@render actionCell(row)}
				</div>
			{/snippet}
		</DataList>
	</div>
{/if}

<ActionDialog
	action="terminate"
	bind:open={terminateOpen}
	fields={{ reason: true, code: true }}
	title={t('adminseason.tournaments.terminate.title', { name: terminating?.name ?? '' })}
	description={t('adminseason.tournaments.terminate.body')}
	confirmLabel={t('adminseason.tournaments.terminate')}
	hidden={{ lichessId: terminating?.lichessId ?? '' }}
	testid="tournament-terminate-form"
	onsuccess={finish}
/>
