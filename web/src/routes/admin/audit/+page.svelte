<script lang="ts">
	import ChainVerify from '#lib/components/admin/ChainVerify.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import RefreshButton from '#lib/components/admin/RefreshButton.svelte';
	import * as Sheet from '#lib/components/ui/sheet/index.js';
	import { auditQuery, describePayload } from '#lib/features/admin/audit/format.js';
	import { adminHref, formatIct } from '#lib/features/admin/format.js';
	import { useWide } from '#lib/features/admin/wide.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiDataTable, renderSnippet, suiColumn } from '#lib/sui/data-table/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const { t, locale } = useI18n();
	const wide = useWide();

	type Row = PageProps['data']['rows'][number];
	const col = suiColumn<Row>();
	let selected = $state<Row | null>(null);
	let open = $state(false);

	const pageHref = (page: number) => {
		const query = auditQuery(data.filters, page);
		return adminHref(`/admin/audit${query ? `?${query}` : ''}`, locale);
	};

	function show(row: Row) {
		selected = row;
		open = true;
	}

	const columns = [
		col.display({
			id: 'seq',
			header: '#',
			enableSorting: false,
			meta: { width: 70, align: 'right' },
			cell: ({ row }) => String(row.original.seq)
		}),
		col.display({
			id: 'at',
			header: t('admin.audit.col.at'),
			enableSorting: false,
			meta: { width: 150 },
			cell: ({ row }) => formatIct(row.original.at, locale)
		}),
		col.display({
			id: 'actor',
			header: t('admin.audit.col.actor'),
			enableSorting: false,
			cell: ({ row }) => row.original.actor
		}),
		col.display({
			id: 'action',
			header: t('admin.audit.col.action'),
			enableSorting: false,
			cell: ({ row }) => renderSnippet(actionCell, row.original)
		}),
		col.display({
			id: 'target',
			header: t('admin.audit.col.target'),
			enableSorting: false,
			cell: ({ row }) => row.original.target ?? '-'
		}),
		col.display({
			id: 'details',
			header: '',
			enableSorting: false,
			meta: { width: 100 },
			cell: ({ row }) => renderSnippet(detailsCell, row.original)
		})
	];
</script>

<svelte:head><title>{t('admin.nav.audit')} - {t('admin.shell.title')}</title></svelte:head>

{#snippet actionCell(row: Row)}
	<code class="text-text">{row.action}</code>
{/snippet}
{#snippet detailsCell(row: Row)}
	<SuiButton size="sm" variant="outline" onclick={() => show(row)} data-testid="audit-details">
		{t('admin.audit.details')}
	</SuiButton>
{/snippet}

<PageHeader title={t('admin.nav.audit')} description={t('admin.audit.intro')}>
	{#snippet actions()}<RefreshButton />{/snippet}
</PageHeader>

<div class="grid grid-cols-[minmax(0,1fr)] gap-4">
	<Panel title={t('admin.audit.verify.title')}>
		<p class="text-text-muted mb-3 text-sm">{t('admin.audit.verify.hint')}</p>
		<ChainVerify lastSeq={data.lastSeq} />
	</Panel>

	<Panel title={t('admin.audit.list.title')}>
		<!-- a plain GET: the page is read again from the address, nothing changes -->
		<form
			method="GET"
			class="mb-4 flex flex-wrap items-end gap-3"
			data-sveltekit-reload
			data-testid="audit-filters"
		>
			{#if locale === 'en'}<input type="hidden" name="lang" value="en" />{/if}
			<label class="grid gap-1 text-sm">
				<span class="text-text-muted">{t('admin.audit.filter.actor')}</span>
				<input
					name="actor"
					value={data.filters.actor ?? ''}
					maxlength="64"
					autocomplete="off"
					class="bg-surface-2 border-border text-text min-h-11 rounded-xl border px-3"
				/>
			</label>
			<label class="grid gap-1 text-sm">
				<span class="text-text-muted">{t('admin.audit.filter.action')}</span>
				<select
					name="action"
					class="bg-surface-2 border-border text-text min-h-11 rounded-xl border px-3"
				>
					<option value="">{t('admin.audit.filter.any')}</option>
					{#each data.actionNames as name (name)}
						<option value={name} selected={name === data.filters.action}>{name}</option>
					{/each}
				</select>
			</label>
			<SuiButton type="submit" variant="outline">{t('admin.audit.filter.apply')}</SuiButton>
		</form>

		{#if data.rows.length === 0}
			<EmptyNote text={t('admin.audit.empty')} />
		{:else if wide.current}
			<SuiDataTable
				data={data.rows}
				{columns}
				rowId={(row) => String(row.seq)}
				pagination="none"
				virtual={false}
				maxHeight={6000}
				size="sm"
				emptyText={t('admin.audit.empty')}
			/>
		{:else}
			<ul class="grid gap-2">
				{#each data.rows as row (row.seq)}
					<li
						class="border-border grid gap-1 rounded-xl border p-3 text-sm"
						data-testid="audit-card"
					>
						<div class="flex items-center justify-between gap-2">
							<code class="text-text break-all">{row.action}</code>
							<span class="text-text-muted text-xs tabular-nums">#{row.seq}</span>
						</div>
						<p class="text-text-muted text-xs">
							{row.actor} · {formatIct(row.at, locale)}{row.target
								? ` · ${row.target}`
								: ''}
						</p>
						<div>
							<SuiButton size="sm" variant="outline" onclick={() => show(row)}
								>{t('admin.audit.details')}</SuiButton
							>
						</div>
					</li>
				{/each}
			</ul>
		{/if}

		<nav
			class="mt-4 flex items-center justify-between gap-3"
			aria-label={t('admin.audit.paging')}
		>
			{#if data.paging.page > 1}
				<SuiButton
					variant="outline"
					size="sm"
					href={pageHref(data.paging.page - 1)}
					data-sveltekit-reload
				>
					{t('admin.ui.prev')}
				</SuiButton>
			{:else}
				<SuiButton variant="outline" size="sm" disabled>{t('admin.ui.prev')}</SuiButton>
			{/if}
			<span class="text-text-muted text-sm tabular-nums"
				>{t('admin.ui.page', { n: data.paging.page })}</span
			>
			{#if data.paging.hasMore}
				<SuiButton
					variant="outline"
					size="sm"
					href={pageHref(data.paging.page + 1)}
					data-sveltekit-reload
				>
					{t('admin.ui.next')}
				</SuiButton>
			{:else}
				<SuiButton variant="outline" size="sm" disabled>{t('admin.ui.next')}</SuiButton>
			{/if}
		</nav>
	</Panel>
</div>

<Sheet.Root bind:open>
	<Sheet.Content
		side="right"
		class="w-full overflow-y-auto p-5 sm:max-w-lg"
		data-testid="audit-drawer"
	>
		{#if selected}
			<Sheet.Header class="p-0">
				<Sheet.Title>{selected.action}</Sheet.Title>
				<Sheet.Description>
					#{selected.seq} · {formatIct(selected.at, locale)} · {selected.actor}
				</Sheet.Description>
			</Sheet.Header>
			<dl class="grid gap-3 text-sm">
				<div>
					<dt class="text-text-muted text-xs font-semibold">
						{t('admin.audit.col.target')}
					</dt>
					<dd class="text-text break-all">{selected.target ?? '-'}</dd>
				</div>
				<div>
					<dt class="text-text-muted text-xs font-semibold">
						{t('admin.audit.payload')}
					</dt>
					<dd>
						<pre
							class="bg-surface-2 text-text mt-1 overflow-x-auto rounded-xl p-3 text-xs whitespace-pre-wrap break-words"
							data-testid="audit-payload">{describePayload(selected.payload)}</pre>
					</dd>
				</div>
			</dl>
		{/if}
	</Sheet.Content>
</Sheet.Root>
