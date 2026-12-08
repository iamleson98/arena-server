<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import AdminTime from '#lib/components/admin-season/AdminTime.svelte';
	import DataList from '#lib/components/admin-season/DataList.svelte';
	import StateChip from '#lib/components/admin-season/StateChip.svelte';
	import { adminHref, spanOf, type Span } from '#lib/features/admin/format.js';
	import {
		REGISTRATION_KEYS,
		SEASON_STATUS_KEYS,
		SEASON_STATUS_TONE,
		statusLabel
	} from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const { t, locale } = useI18n();
	type Row = PageData['seasons'][number];

	const spanText = (span: Span) => t(`adminseason.span.${span.unit}`, { value: span.value });
	const inText = (row: Row) =>
		row.next
			? t('adminseason.seasons.next', {
					step: statusLabel(t, SEASON_STATUS_KEYS, row.next.to),
					span: spanText(spanOf(row.next.at - data.serverNow))
				})
			: t('adminseason.seasons.noNext');
	const people = (row: Row) => Object.values(row.participants).reduce((sum, n) => sum + n, 0);

	const col = suiColumn<Row>();
	const columns = [
		col.display({
			id: 'name',
			header: t('adminseason.seasons.col.name'),
			cell: ({ row }) => renderSnippet(nameCell, row.original)
		}),
		col.display({
			id: 'status',
			header: t('adminseason.seasons.col.status'),
			cell: ({ row }) => renderSnippet(statusCell, row.original)
		}),
		col.display({
			id: 'window',
			header: t('adminseason.seasons.col.window'),
			cell: ({ row }) => renderSnippet(windowCell, row.original)
		}),
		col.display({
			id: 'registration',
			header: t('adminseason.seasons.col.registration'),
			cell: ({ row }) => statusLabel(t, REGISTRATION_KEYS, row.original.registration)
		}),
		col.display({
			id: 'people',
			header: t('adminseason.seasons.col.people'),
			meta: { align: 'right' },
			cell: ({ row }) => String(people(row.original))
		}),
		col.display({
			id: 'next',
			header: t('adminseason.seasons.col.next'),
			cell: ({ row }) => inText(row.original)
		})
	];
</script>

<svelte:head><title>{t('adminseason.seasons.title')}</title></svelte:head>

{#snippet nameCell(row: Row)}
	<a
		class="text-primary font-medium underline"
		href={adminHref(`/admin/seasons/${row.id}`, locale)}
	>
		{row.name}
	</a>
{/snippet}
{#snippet statusCell(row: Row)}
	<StateChip status={row.status} keys={SEASON_STATUS_KEYS} tones={SEASON_STATUS_TONE} />
{/snippet}
{#snippet windowCell(row: Row)}
	<div class="grid gap-1 text-sm">
		<p>
			<span class="text-text-muted text-xs">{t('adminseason.seasons.from')}</span>
			<AdminTime at={row.startsAt} />
		</p>
		<p>
			<span class="text-text-muted text-xs">{t('adminseason.seasons.to')}</span>
			<AdminTime at={row.endsAt} />
		</p>
	</div>
{/snippet}

<PageHeader title={t('adminseason.seasons.title')} description={t('adminseason.seasons.intro')}>
	{#snippet actions()}
		<SuiButton href={adminHref('/admin/seasons/new', locale)} data-testid="season-new">
			{t('adminseason.seasons.new')}
		</SuiButton>
	{/snippet}
</PageHeader>

{#if data.seasons.length === 0}
	<EmptyNote text={t('adminseason.seasons.empty')}>
		<SuiButton href={adminHref('/admin/seasons/new', locale)}
			>{t('adminseason.seasons.new')}</SuiButton
		>
	</EmptyNote>
{:else}
	<div data-testid="seasons-list">
		<DataList
			rows={data.seasons}
			{columns}
			rowId={(row) => row.id}
			emptyText={t('adminseason.seasons.empty')}
			label={t('adminseason.seasons.title')}
		>
			{#snippet card(row)}
				<div class="grid gap-2">
					<div class="flex items-start justify-between gap-2">
						{@render nameCell(row)}
						{@render statusCell(row)}
					</div>
					{@render windowCell(row)}
					<p class="text-text-muted text-sm">{inText(row)}</p>
					<p class="text-text-muted text-sm tabular-nums">
						{t('adminseason.seasons.people', { count: people(row) })} ·
						{statusLabel(t, REGISTRATION_KEYS, row.registration)}
					</p>
				</div>
			{/snippet}
		</DataList>
	</div>
{/if}
