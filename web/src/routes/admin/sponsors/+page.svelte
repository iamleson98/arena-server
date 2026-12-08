<script lang="ts" module>
	import type { AdminSponsor } from '#lib/server/sponsors/service.js';
	export type Row = AdminSponsor;
</script>

<script lang="ts">
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import AdminActionForm from '#lib/components/admin/AdminActionForm.svelte';
	import ConfirmAction from '#lib/components/admin/ConfirmAction.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import RefreshButton from '#lib/components/admin/RefreshButton.svelte';
	import SponsorLogoThumb from '#lib/components/admin/SponsorLogoThumb.svelte';
	import SponsorOrder from '#lib/components/admin/SponsorOrder.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import { actionUrl, adminHref, formatIct } from '#lib/features/admin/format.js';
	import { useWide } from '#lib/features/admin/wide.svelte.js';
	import { TIER_KEYS, clickRate, statusView } from '#lib/features/admin/sponsors/model.js';
	import { formatInt, formatMoney } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiDataTable, renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const { t, locale } = useI18n();
	const col = suiColumn<Row>();
	const wide = useWide();

	const windowText = (row: Row): string => {
		if (row.startsAt === null && row.endsAt === null) return t('admin.sponsors.window.always');
		const from = row.startsAt === null ? '…' : formatIct(row.startsAt, locale);
		const to = row.endsAt === null ? '…' : formatIct(row.endsAt, locale);
		return `${from} → ${to}`;
	};

	const columns = [
		col.display({
			id: 'sponsor',
			header: t('admin.sponsors.col.sponsor'),
			enableSorting: false,
			cell: ({ row }) => renderSnippet(sponsorCell, row.original)
		}),
		col.display({
			id: 'tier',
			header: t('admin.sponsors.col.tier'),
			enableSorting: false,
			meta: { width: 90 },
			cell: ({ row }) => t(TIER_KEYS[row.original.tier])
		}),
		col.display({
			id: 'status',
			header: t('admin.sponsors.col.status'),
			enableSorting: false,
			meta: { width: 120 },
			cell: ({ row }) => renderSnippet(statusCell, row.original)
		}),
		col.display({
			id: 'window',
			header: t('admin.sponsors.col.window'),
			enableSorting: false,
			cell: ({ row }) => windowText(row.original)
		}),
		col.display({
			id: 'stats',
			header: t('admin.sponsors.col.stats'),
			enableSorting: false,
			meta: { align: 'right', width: 130 },
			cell: ({ row }) => renderSnippet(statsCell, row.original)
		}),
		col.display({
			id: 'amount',
			header: t('admin.sponsors.col.amount'),
			enableSorting: false,
			meta: { align: 'right', width: 150 },
			cell: ({ row }) => renderSnippet(amountCell, row.original)
		}),
		col.display({
			id: 'actions',
			header: '',
			enableSorting: false,
			meta: { width: 270 },
			cell: ({ row }) => renderSnippet(actionsCell, row.original)
		})
	];
</script>

<svelte:head><title>{t('admin.nav.sponsors')} - {t('admin.shell.title')}</title></svelte:head>

{#snippet sponsorCell(row: Row)}
	<a
		href={adminHref(`/admin/sponsors/${row.id}`, locale)}
		class="text-text flex min-h-11 items-center gap-3 no-underline"
		data-testid="sponsor-name"
	>
		<SponsorLogoThumb logo={row.logo} name={row.name} />
		<span class="min-w-0">
			<b class="block font-semibold">{row.name}</b>
			<small class="text-text-muted block text-xs">{row.displayHost}</small>
		</span>
	</a>
{/snippet}

{#snippet statusCell(row: Row)}
	{@const view = statusView(row.status)}
	<StatusPill tone={view.tone}>{t(view.label)}</StatusPill>
{/snippet}

{#snippet statsCell(row: Row)}
	{@const rate = clickRate(row.totals.clicks, row.totals.impressions)}
	<span class="tabular-nums">
		{t('admin.sponsors.stats', {
			clicks: formatInt(row.totals.clicks, locale),
			views: formatInt(row.totals.impressions, locale)
		})}
	</span>
	{#if rate !== null}<small class="text-text-muted block text-xs">{rate}%</small>{/if}
{/snippet}

{#snippet amountCell(row: Row)}
	{#if row.amount === null}
		<span class="text-text-muted">-</span>
	{:else}
		<span class="tabular-nums">{formatMoney(row.amount, row.currency, locale)}</span>
		<small class="text-text-muted block text-xs">
			{row.showAmount
				? t('admin.sponsors.amount.public')
				: t('admin.sponsors.amount.private')}
		</small>
	{/if}
{/snippet}

{#snippet actionsCell(row: Row)}
	{@render rowActions(row)}
{/snippet}

{#snippet rowActions(row: Row)}
	<div class="flex flex-wrap items-center justify-end gap-1.5">
		<SuiButton
			href={adminHref(`/admin/sponsors/${row.id}`, locale)}
			variant="outline"
			size="sm"
		>
			{t('admin.ui.edit')}
		</SuiButton>
		<AdminActionForm action={actionUrl('visibility', locale)} class="inline-flex">
			{#snippet children({ busy })}
				<input type="hidden" name="id" value={row.id} />
				<input type="hidden" name="active" value={row.active ? 'false' : 'true'} />
				<SuiButton
					type="submit"
					variant="ghost"
					size="sm"
					loading={busy}
					data-testid="toggle-active"
				>
					{row.active ? t('admin.sponsors.hide') : t('admin.sponsors.show')}
				</SuiButton>
			{/snippet}
		</AdminActionForm>
		{#if row.active}
			<ConfirmAction
				action="delete"
				triggerLabel={t('admin.ui.delete')}
				title={t('admin.sponsors.delete.title', { name: row.name })}
				description={t('admin.sponsors.delete.body')}
				confirmLabel={t('admin.ui.delete')}
				reasonLabel={t('admin.ui.reason')}
				fields={{ id: row.id }}
				testid="delete-sponsor"
			/>
		{/if}
	</div>
{/snippet}

<PageHeader title={t('admin.nav.sponsors')} description={t('admin.sponsors.intro')}>
	{#snippet actions()}
		<RefreshButton />
		<SuiButton
			href={adminHref('/admin/sponsors/new', locale)}
			startIcon={PlusIcon}
			data-testid="new-sponsor"
		>
			{t('admin.sponsors.new')}
		</SuiButton>
	{/snippet}
</PageHeader>

{#if data.sponsors.length === 0}
	<Panel>
		<EmptyNote text={t('admin.sponsors.empty')}>
			<SuiButton href={adminHref('/admin/sponsors/new', locale)} startIcon={PlusIcon}>
				{t('admin.sponsors.new')}
			</SuiButton>
		</EmptyNote>
	</Panel>
{:else}
	<div class="grid grid-cols-[minmax(0,1fr)] gap-4">
		{#if data.moneyTotals.length > 0}
			<Panel title={t('admin.sponsors.money.title')} testid="money-totals">
				<ul class="grid gap-y-1">
					{#each data.moneyTotals as total (total.currency)}
						<li class="flex items-baseline justify-between gap-3 text-sm">
							<span class="text-text-muted">{total.currency}</span>
							<span class="text-text tabular-nums">
								<b>{formatMoney(total.active, total.currency, locale)}</b>
								<span class="text-text-muted text-xs">
									{t('admin.sponsors.money.of', {
										all: formatMoney(total.all, total.currency, locale)
									})}
								</span>
							</span>
						</li>
					{/each}
				</ul>
				<p class="text-text-muted mt-2 text-xs">{t('admin.sponsors.money.note')}</p>
			</Panel>
		{/if}

		<Panel title={t('admin.sponsors.order.title')} testid="order-panel">
			<p class="text-text-muted mb-3 text-sm">{t('admin.sponsors.order.hint')}</p>
			<SponsorOrder entries={data.sponsors} />
		</Panel>

		<Panel title={t('admin.sponsors.list.title')}>
			{#if wide.current}
				<div data-testid="sponsor-table">
					<SuiDataTable
						data={data.sponsors}
						{columns}
						rowId={(row) => row.id}
						pagination="none"
						virtual={false}
						maxHeight={4000}
						size="md"
						emptyText={t('admin.sponsors.empty')}
					/>
				</div>
			{:else}
				<ul class="grid grid-cols-[minmax(0,1fr)] gap-3" data-testid="sponsor-cards">
					{#each data.sponsors as row (row.id)}
						{@const view = statusView(row.status)}
						<li
							class="border-border grid gap-2 rounded-xl border p-3"
							data-testid="sponsor-card"
						>
							<div class="flex items-center justify-between gap-2">
								<a
									href={adminHref(`/admin/sponsors/${row.id}`, locale)}
									class="text-text flex min-w-0 items-center gap-3 no-underline"
								>
									<SponsorLogoThumb
										logo={row.logo}
										name={row.name}
										width={56}
										height={36}
									/>
									<span class="min-w-0">
										<b class="block truncate">{row.name}</b>
										<small class="text-text-muted block truncate text-xs"
											>{row.displayHost}</small
										>
									</span>
								</a>
								<StatusPill tone={view.tone}>{t(view.label)}</StatusPill>
							</div>
							<dl class="text-text-muted grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
								<dt>{t('admin.sponsors.col.tier')}</dt>
								<dd class="text-text text-right">{t(TIER_KEYS[row.tier])}</dd>
								<dt>{t('admin.sponsors.col.window')}</dt>
								<dd class="text-text text-right">{windowText(row)}</dd>
								<dt>{t('admin.sponsors.col.stats')}</dt>
								<dd class="text-text text-right tabular-nums">
									{t('admin.sponsors.stats', {
										clicks: formatInt(row.totals.clicks, locale),
										views: formatInt(row.totals.impressions, locale)
									})}
								</dd>
								{#if row.amount !== null}
									<dt>{t('admin.sponsors.col.amount')}</dt>
									<dd class="text-text text-right tabular-nums">
										{formatMoney(row.amount, row.currency, locale)}
										({row.showAmount
											? t('admin.sponsors.amount.public')
											: t('admin.sponsors.amount.private')})
									</dd>
								{/if}
							</dl>
							{@render rowActions(row)}
						</li>
					{/each}
				</ul>
			{/if}
			<p class="text-text-muted mt-3 flex items-center gap-1.5 text-xs">
				<ExternalLinkIcon class="size-3.5" aria-hidden="true" />
				{t('admin.sponsors.viewsNote')}
			</p>
		</Panel>
	</div>
{/if}
