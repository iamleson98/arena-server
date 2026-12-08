<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import { TOURNAMENT_STATUS_KEYS, statusLabel } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { AdminTournamentRow, AdminTournamentsModel } from '#lib/server/portal/index.js';
	import { renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import AdminTime from './AdminTime.svelte';
	import DataList from './DataList.svelte';

	// The season's tournaments as the mirror holds them: name, start, status and how many result
	// rows are final. Read-only.
	let { model }: { model: AdminTournamentsModel } = $props();
	const { t } = useI18n();
	type Row = AdminTournamentRow;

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
			id: 'results',
			header: t('adminseason.tournaments.col.results'),
			meta: { align: 'right' },
			cell: ({ row }) => `${row.original.finalRows}/${row.original.resultRows}`
		})
	];
</script>

{#snippet nameCell(row: Row)}
	<div class="grid gap-0.5">
		<span class="text-text font-medium">{row.name}</span>
		<span class="text-text-muted text-xs">
			{row.kind === 'swiss'
				? t('adminseason.tournaments.swiss')
				: t('adminseason.tournaments.arena')}
			· {row.clock}
		</span>
	</div>
{/snippet}
{#snippet startCell(row: Row)}<AdminTime at={row.startsAt} />{/snippet}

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
				</div>
			{/snippet}
		</DataList>
	</div>
{/if}
