<script lang="ts">
	import { goto } from '$app/navigation';
	import AdminActionForm from '#lib/components/admin/AdminActionForm.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import * as Sheet from '#lib/components/ui/sheet/index.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import {
		PARTICIPANT_STATUS_KEYS,
		PARTICIPANT_STATUS_TONE,
		pageHref
	} from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { AdminParticipantRow, AdminParticipantsModel } from '#lib/server/portal/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import {
		renderSnippet,
		suiColumn,
		suiDownloadCsv,
		type SuiCsvColumn
	} from '#lib/sui/data-table/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import ActionDialog from './ActionDialog.svelte';
	import AdminTime from './AdminTime.svelte';
	import DataList from './DataList.svelte';
	import Pager from './Pager.svelte';
	import SeasonPicker from './SeasonPicker.svelte';
	import StateChip from './StateChip.svelte';

	let {
		seasons,
		season,
		model,
		filters,
		bands
	}: {
		seasons: { id: string; name: string; status: string }[];
		season: {
			id: string;
			name: string;
			status: string;
			registration: string;
			frozen: boolean;
		};
		model: AdminParticipantsModel;
		filters: { status: string; band: string; q: string };
		bands: string[];
	} = $props();
	const { t, locale } = useI18n();

	type Row = AdminParticipantRow;
	const frozen = $derived(season.status === 'final');

	let selected = $state<string[]>([]);
	let open = $state<Row | null>(null);
	let sheetOpen = $state(false);
	let removeOpen = $state(false);
	let dqOpen = $state(false);
	let reinstateOpen = $state(false);
	let bulkOpen = $state(false);
	let notice = $state('');

	const pendingSelected = $derived(
		model.rows.filter((row) => selected.includes(row.userId) && row.status === 'pending')
	);

	const href = (page: number) =>
		pageHref(
			'/admin/participants',
			{
				season: season.id,
				status: filters.status,
				band: filters.band,
				q: filters.q,
				size: model.paging.pageSize === 50 ? '' : model.paging.pageSize,
				page: page === 1 ? '' : page
			},
			locale
		);

	/** One sentence for the Lichess side of a change (allow-lists), empty when nothing was needed. */
	const lichessText = (info: unknown): string => {
		const lichess = info as { refreshed: number; failed: number; pending: boolean } | null;
		if (!lichess) return '';
		if (lichess.pending) return t('adminseason.notice.lichessPending');
		if (lichess.refreshed + lichess.failed === 0) return '';
		return t('adminseason.notice.lichess', { ok: lichess.refreshed, failed: lichess.failed });
	};
	const say = (key: Parameters<typeof t>[0], data: unknown) => {
		const body = data as { lichess?: unknown; approved?: number; skipped?: number } | undefined;
		notice = [
			t(key, { approved: body?.approved ?? 0, skipped: body?.skipped ?? 0 }),
			lichessText(body?.lichess)
		]
			.filter((part) => part !== '')
			.join(' ');
		selected = [];
		sheetOpen = false;
	};

	const csvColumns: SuiCsvColumn<Row>[] = [
		{ id: 'username', header: 'username', value: (row) => row.username },
		{ id: 'status', header: 'status', value: (row) => row.status },
		{ id: 'band', header: 'band', value: (row) => row.band ?? '' },
		{ id: 'joinedAt', header: 'joinedAt', value: (row) => new Date(row.joinedAt).toISOString() }
	];
	const exportCsv = () =>
		suiDownloadCsv(model.rows, csvColumns, `participants-${season.id.slice(0, 12)}.csv`);

	const col = suiColumn<Row>();
	const columns = [
		col.display({
			id: 'player',
			header: t('adminseason.participants.col.player'),
			cell: ({ row }) => renderSnippet(playerCell, row.original)
		}),
		col.display({
			id: 'status',
			header: t('adminseason.participants.col.status'),
			cell: ({ row }) => renderSnippet(statusCell, row.original)
		}),
		col.display({
			id: 'band',
			header: t('adminseason.participants.col.band'),
			cell: ({ row }) => row.original.band ?? '-'
		}),
		col.display({
			id: 'rank',
			header: t('adminseason.participants.col.rank'),
			meta: { align: 'right' },
			cell: ({ row }) =>
				row.original.rank === null
					? '-'
					: `${row.original.rank} · ${row.original.points?.toFixed(1)}`
		}),
		col.display({
			id: 'joined',
			header: t('adminseason.participants.col.joined'),
			cell: ({ row }) => renderSnippet(joinedCell, row.original)
		}),
		col.display({
			id: 'open',
			header: '',
			cell: ({ row }) => renderSnippet(openCell, row.original)
		})
	];

	const show = (row: Row) => {
		open = row;
		sheetOpen = true;
	};
	const ask = (kind: 'remove' | 'disqualify' | 'reinstate') => {
		sheetOpen = false;
		if (kind === 'remove') removeOpen = true;
		else if (kind === 'disqualify') dqOpen = true;
		else reinstateOpen = true;
	};
	const hidden = $derived({ seasonId: season.id, userId: open?.userId ?? '' });
</script>

{#snippet playerCell(row: Row)}
	<div class="flex flex-wrap items-center gap-1.5">
		<span class="text-text font-medium">{row.username}</span>
		{#if row.title}<span class="text-text-muted text-xs">{row.title}</span>{/if}
		{#if row.disabled || row.tosViolation}
			<span class="text-danger text-xs font-semibold"
				>{t('adminseason.participants.lichessFlag')}</span
			>
		{/if}
		{#if row.openFlagReports > 0}
			<span class="text-warn text-xs font-semibold"
				>{t('adminseason.participants.openReport')}</span
			>
		{/if}
	</div>
{/snippet}
{#snippet statusCell(row: Row)}
	<StateChip status={row.status} keys={PARTICIPANT_STATUS_KEYS} tones={PARTICIPANT_STATUS_TONE} />
{/snippet}
{#snippet joinedCell(row: Row)}<AdminTime at={row.joinedAt} />{/snippet}
{#snippet openCell(row: Row)}
	<SuiButton
		variant="outline"
		size="sm"
		onclick={() => show(row)}
		aria-label={t('adminseason.participants.details', { name: row.username })}
		data-testid="participant-open"
	>
		{t('adminseason.participants.open')}
	</SuiButton>
{/snippet}

<SeasonPicker
	path="/admin/participants"
	{seasons}
	seasonId={season.id}
	filters={[
		{
			name: 'status',
			label: t('adminseason.participants.col.status'),
			value: filters.status,
			items: [
				{ value: '', label: t('adminseason.filter.all') },
				...Object.entries(PARTICIPANT_STATUS_KEYS).map(([value, key]) => ({
					value,
					label: `${t(key)} (${model.counts[value] ?? 0})`
				}))
			]
		},
		{
			name: 'band',
			label: t('adminseason.participants.col.band'),
			value: filters.band,
			items: [
				{ value: '', label: t('adminseason.filter.all') },
				...bands.map((band) => ({ value: band, label: band }))
			]
		},
		{
			name: 'size',
			label: t('adminseason.filter.pageSize'),
			value: String(model.paging.pageSize),
			items: [25, 50, 100, 200].map((n) => ({ value: String(n), label: String(n) }))
		}
	]}
/>

<form
	method="GET"
	class="mb-4 flex flex-wrap items-end gap-3"
	onsubmit={(event) => {
		event.preventDefault();
		const query = new FormData(event.currentTarget).get('q');
		void goto(
			pageHref(
				'/admin/participants',
				{
					season: season.id,
					status: filters.status,
					band: filters.band,
					q: String(query ?? '')
				},
				locale
			)
		);
	}}
>
	<div class="min-w-[14rem] flex-1 sm:flex-none">
		<SuiInput
			name="q"
			type="search"
			value={filters.q}
			label={t('adminseason.participants.search')}
			placeholder={t('adminseason.participants.search.hint')}
		/>
	</div>
	<SuiButton type="submit" variant="outline">{t('adminseason.participants.searchGo')}</SuiButton>
	<div class="ml-auto flex flex-wrap gap-2">
		<SuiButton
			variant="outline"
			onclick={exportCsv}
			disabled={model.rows.length === 0}
			data-testid="participants-export"
		>
			{t('adminseason.participants.export')}
		</SuiButton>
		{#if season.registration === 'approval' && !frozen}
			<SuiButton
				disabled={pendingSelected.length === 0}
				onclick={() => (bulkOpen = true)}
				data-testid="participants-bulk"
			>
				{t('adminseason.participants.bulk', { count: pendingSelected.length })}
			</SuiButton>
		{/if}
	</div>
</form>

{#if notice}
	<p class="text-success mb-3 text-sm" role="status" data-testid="participants-notice">
		{notice}
	</p>
{/if}

{#if model.rows.length === 0}
	<EmptyNote text={t('adminseason.participants.empty')} />
{:else}
	<div data-testid="participants-list">
		<DataList
			rows={model.rows}
			{columns}
			rowId={(row) => row.userId}
			emptyText={t('adminseason.participants.empty')}
			label={t('adminseason.nav.participants')}
			enableSelection={season.registration === 'approval' && !frozen}
			onSelectionChange={(_rows, ids) => (selected = ids)}
		>
			{#snippet card(row)}
				<div class="grid gap-2">
					<div class="flex items-start justify-between gap-2">
						{@render playerCell(row)}
						{@render statusCell(row)}
					</div>
					<p class="text-text-muted text-sm">
						{row.band ?? '-'} · <AdminTime at={row.joinedAt} />
					</p>
					<div class="flex items-center justify-between gap-2">
						{#if season.registration === 'approval' && !frozen && row.status === 'pending'}
							<SuiCheckbox
								checked={selected.includes(row.userId)}
								onCheckedChange={(on) =>
									(selected = on
										? [...selected, row.userId]
										: selected.filter((id) => id !== row.userId))}
								label={t('adminseason.participants.select')}
							/>
						{:else}<span></span>{/if}
						{@render openCell(row)}
					</div>
				</div>
			{/snippet}
		</DataList>
	</div>
	<Pager
		page={model.paging.page}
		pageSize={model.paging.pageSize}
		total={model.paging.total}
		{href}
	/>
{/if}

<Sheet.Root bind:open={sheetOpen}>
	<Sheet.Content
		side="right"
		class="w-full overflow-y-auto sm:max-w-md"
		data-testid="participant-drawer"
	>
		{#if open}
			<Sheet.Header>
				<Sheet.Title>{open.username}</Sheet.Title>
				<Sheet.Description>{t('adminseason.participants.drawer.intro')}</Sheet.Description>
			</Sheet.Header>
			<div class="grid gap-4 px-4 pb-6 text-sm">
				<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
					<dt class="text-text-muted">{t('adminseason.participants.col.status')}</dt>
					<dd>
						<StateChip
							status={open.status}
							keys={PARTICIPANT_STATUS_KEYS}
							tones={PARTICIPANT_STATUS_TONE}
						/>
					</dd>
					{#if open.reason}
						<dt class="text-text-muted">{t('adminseason.participants.reason')}</dt>
						<dd class="break-words">{open.reason}</dd>
					{/if}
					<dt class="text-text-muted">{t('adminseason.participants.col.band')}</dt>
					<dd>{open.band ?? '-'}</dd>
					<dt class="text-text-muted">{t('adminseason.participants.ratingJoin')}</dt>
					<dd class="tabular-nums">
						{open.ratingAtJoin ?? '-'} / {open.ratingPeak90 ?? '-'}
					</dd>
					<dt class="text-text-muted">{t('adminseason.participants.col.rank')}</dt>
					<dd class="tabular-nums">
						{open.rank === null ? '-' : `${open.rank} · ${open.points?.toFixed(2)}`}
					</dd>
					<dt class="text-text-muted">{t('adminseason.participants.col.joined')}</dt>
					<dd><AdminTime at={open.joinedAt} /></dd>
					<dt class="text-text-muted">{t('adminseason.participants.rules')}</dt>
					<dd>
						{open.rulesVersionAccepted ?? '-'}
						{#if open.rulesAcceptedAt}(<AdminTime at={open.rulesAcceptedAt} />){/if}
					</dd>
					<dt class="text-text-muted">{t('adminseason.participants.team')}</dt>
					<dd>{open.inTeam ? t('adminseason.yes') : t('adminseason.no')}</dd>
					<dt class="text-text-muted">{t('adminseason.participants.lichessFlags')}</dt>
					<dd>
						{open.disabled || open.tosViolation
							? [
									open.disabled ? t('adminseason.flag.disabled') : '',
									open.tosViolation ? t('adminseason.flag.tosViolation') : ''
								]
									.filter(Boolean)
									.join(', ')
							: t('adminseason.none')}
					</dd>
					<dt class="text-text-muted">{t('adminseason.participants.profile')}</dt>
					<dd>
						{#if open.profileSyncedAt}<AdminTime
								at={open.profileSyncedAt}
							/>{:else}-{/if}
					</dd>
				</dl>

				{#if !frozen}
					<div class="grid gap-2" data-testid="participant-actions">
						{#if open.status === 'pending' && !season.frozen}
							<AdminActionForm
								action={actionUrl('approve', locale)}
								onsuccess={(data) => say('adminseason.notice.approved', data)}
							>
								{#snippet children({ busy })}
									<input type="hidden" name="seasonId" value={season.id} />
									<input type="hidden" name="userId" value={open!.userId} />
									<SuiButton
										type="submit"
										loading={busy}
										class="w-full"
										data-testid="participant-approve"
									>
										{t('adminseason.participants.approve')}
									</SuiButton>
								{/snippet}
							</AdminActionForm>
						{/if}
						{#if open.status === 'dq' || open.status === 'removed'}
							<SuiButton
								variant="outline"
								onclick={() => ask('reinstate')}
								data-testid="participant-reinstate"
							>
								{t('adminseason.participants.reinstate')}
							</SuiButton>
						{/if}
						{#if season.frozen && (open.status === 'pending' || open.status === 'active')}
							<p class="text-text-muted" data-testid="participant-frozen-hint">
								{t('adminseason.participants.frozenHint')}
							</p>
						{:else if open.status === 'pending' || open.status === 'active'}
							<SuiButton
								variant="outline"
								color="error"
								onclick={() => ask('remove')}
								data-testid="participant-remove"
							>
								{t('adminseason.participants.remove')}
							</SuiButton>
						{/if}
						{#if open.status !== 'dq'}
							<SuiButton
								variant="outline"
								color="error"
								onclick={() => ask('disqualify')}
								data-testid="participant-dq"
							>
								{t('adminseason.participants.disqualify')}
							</SuiButton>
						{/if}
					</div>
				{:else}
					<p class="text-text-muted">{t('adminseason.participants.frozen')}</p>
				{/if}
			</div>
		{/if}
	</Sheet.Content>
</Sheet.Root>

<ActionDialog
	action="remove"
	bind:open={removeOpen}
	title={t('adminseason.participants.remove.title', { name: open?.username ?? '' })}
	description={t('adminseason.participants.remove.body')}
	confirmLabel={t('adminseason.participants.remove')}
	{hidden}
	testid="participant-remove-form"
	onsuccess={(data) => say('adminseason.notice.removed', data)}
/>
<ActionDialog
	action="disqualify"
	bind:open={dqOpen}
	fields={{ reason: true, code: true }}
	title={t('adminseason.participants.disqualify.title', { name: open?.username ?? '' })}
	description={t('adminseason.participants.disqualify.body')}
	confirmLabel={t('adminseason.participants.disqualify')}
	{hidden}
	testid="participant-dq-form"
	onsuccess={(data) => say('adminseason.notice.disqualified', data)}
/>
<ActionDialog
	action="reinstate"
	bind:open={reinstateOpen}
	destructive={false}
	fields={{ reason: true, code: season.frozen }}
	title={t('adminseason.participants.reinstate.title', { name: open?.username ?? '' })}
	description={t('adminseason.participants.reinstate.body')}
	confirmLabel={t('adminseason.participants.reinstate')}
	{hidden}
	testid="participant-reinstate-form"
	onsuccess={(data) => say('adminseason.notice.reinstated', data)}
/>
<ActionDialog
	action="bulkApprove"
	bind:open={bulkOpen}
	destructive={false}
	fields={{}}
	title={t('adminseason.participants.bulk.title', { count: pendingSelected.length })}
	description={t('adminseason.participants.bulk.body')}
	confirmLabel={t('adminseason.participants.bulk.confirm')}
	hidden={{ seasonId: season.id, userId: pendingSelected.map((row) => row.userId) }}
	testid="participants-bulk-form"
	onsuccess={(data) => say('adminseason.notice.bulk', data)}
/>
