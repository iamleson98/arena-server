<script module lang="ts">
	export type TableRow = {
		userId: string;
		username: string;
		title: string | null;
		band: string | null;
		rank: number;
		points: number;
		countedCount: number;
		bestRanks: number[];
		delta: number | null;
		provisional: boolean;
		me: boolean;
	};
</script>

<script lang="ts">
	import { SuiDataTable, renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import { formatPoints } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import PlayerAvatar from './PlayerAvatar.svelte';
	import RankDelta from './RankDelta.svelte';
	import RankMedal from './RankMedal.svelte';
	import Sparkline from './Sparkline.svelte';
	import TitleChip from './TitleChip.svelte';
	import { goto } from '$app/navigation';

	let { rows, caption }: { rows: TableRow[]; caption: string } = $props();
	const { t, locale, localized } = useI18n();
	const col = suiColumn<TableRow>();

	const columns = [
		col.display({
			id: 'rank',
			header: t('site.col.rank'),
			enableSorting: false,
			meta: { width: 64 },
			cell: ({ row }) => renderSnippet(rankCell, row.original)
		}),
		col.display({
			id: 'player',
			header: t('site.col.player'),
			enableSorting: false,
			cell: ({ row }) => renderSnippet(playerCell, row.original)
		}),
		col.display({
			id: 'points',
			header: t('site.col.points'),
			enableSorting: false,
			meta: { align: 'right', width: 110 },
			cell: ({ row }) => renderSnippet(pointsCell, row.original)
		}),
		col.display({
			id: 'count',
			header: t('site.col.tournaments'),
			enableSorting: false,
			meta: { align: 'right', width: 110 },
			cell: ({ row }) => String(row.original.countedCount)
		}),
		col.display({
			id: 'form',
			header: t('site.col.form'),
			enableSorting: false,
			meta: { width: 120 },
			cell: ({ row }) => renderSnippet(formCell, row.original)
		}),
		col.display({
			id: 'delta',
			header: t('site.col.change'),
			enableSorting: false,
			meta: { align: 'right', width: 90 },
			cell: ({ row }) => renderSnippet(deltaCell, row.original)
		})
	];
</script>

{#snippet rankCell(row: TableRow)}
	<RankMedal rank={row.rank} />
{/snippet}
{#snippet playerCell(row: TableRow)}
	<a
		href={localized(`/players/${row.userId}`)}
		class="flex min-h-11 items-center gap-2.5 rounded-lg"
		data-testid="table-player"
	>
		<PlayerAvatar userId={row.userId} username={row.username} size={36} />
		<span class="text-text font-semibold">{row.username}</span>
		<TitleChip title={row.title} />
		{#if row.band}<span class="text-text-muted text-xs">{row.band}</span>{/if}
		{#if row.me}<span class="text-primary text-xs font-bold">{t('site.you')}</span>{/if}
	</a>
{/snippet}
{#snippet pointsCell(row: TableRow)}
	<b class="tabular-nums">{formatPoints(row.points, locale)}{row.provisional ? '*' : ''}</b>
{/snippet}
{#snippet formCell(row: TableRow)}
	{#if row.bestRanks.length > 0}<Sparkline ranks={row.bestRanks} />{/if}
{/snippet}
{#snippet deltaCell(row: TableRow)}
	<RankDelta delta={row.delta} />
{/snippet}

<div data-testid="standings-table">
	<p class="sr-only" id="standings-caption">{caption}</p>
	<SuiDataTable
		data={rows}
		{columns}
		rowId={(row) => row.userId}
		pagination="none"
		virtual={false}
		maxHeight={6000}
		size="md"
		emptyText={t('site.standings.empty')}
		onRowClick={(row) => goto(localized(`/players/${row.userId}`))}
	/>
</div>
