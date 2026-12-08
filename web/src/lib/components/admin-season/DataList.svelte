<!-- eslint-disable-next-line @typescript-eslint/no-explicit-any -- the bound SuiDataTable itself puts on its rows -->
<script lang="ts" generics="T extends Record<string, any>">
	import type { Snippet } from 'svelte';
	import { SuiDataTable, type SuiDataTableColumn } from '#lib/sui/data-table/index.js';
	import { suiMobileQuery } from '#lib/sui/mobile.svelte.js';

	// A table on a desktop and one card per row on a phone: the same rows, the same actions.
	let {
		rows,
		columns,
		card,
		rowId,
		emptyText,
		enableSelection = false,
		onSelectionChange,
		onRowClick,
		label
	}: {
		rows: T[];
		columns: SuiDataTableColumn<T>[];
		card: Snippet<[T]>;
		rowId: (row: T, index: number) => string;
		emptyText: string;
		enableSelection?: boolean;
		onSelectionChange?: (rows: T[], ids: string[]) => void;
		onRowClick?: (row: T, index: number) => void;
		label: string;
	} = $props();

	const mobile = suiMobileQuery();
</script>

{#if mobile.current}
	<ul class="grid gap-3" aria-label={label}>
		{#each rows as row, index (rowId(row, index))}
			<li
				class="bg-surface border-border rounded-(--radius-card) border p-4"
				style="box-shadow: var(--shadow-card)"
			>
				{@render card(row)}
			</li>
		{:else}
			<li class="text-text-muted py-4 text-sm">{emptyText}</li>
		{/each}
	</ul>
{:else}
	<SuiDataTable
		data={rows}
		{columns}
		{rowId}
		{emptyText}
		{enableSelection}
		{onSelectionChange}
		{onRowClick}
		pagination="none"
		virtual={false}
		maxHeight={4000}
		class="max-w-full"
	/>
{/if}
