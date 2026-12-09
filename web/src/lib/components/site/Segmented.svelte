<script lang="ts">
	interface Item {
		key: string;
		label: string;
		href: string;
		count?: number;
	}
	let { items, active, label }: { items: Item[]; active: string | null; label: string } =
		$props();
</script>

<nav aria-label={label} class="max-w-full">
	<ul
		class="bg-surface-2 border-border inline-flex max-w-full gap-0.5 overflow-x-auto rounded-[0.875rem] border p-[3px]"
	>
		{#each items as item (item.key)}
			{@const on = item.key === active}
			<li>
				<a
					href={item.href}
					aria-current={on ? 'page' : undefined}
					data-sveltekit-reset="false"
					class="inline-flex min-h-11 items-center gap-1.5 rounded-[0.6875rem] px-3.5 text-sm font-semibold whitespace-nowrap transition-colors {on
						? 'bg-surface text-text shadow-[0_1px_6px_rgb(0_0_0/0.25)]'
						: 'text-text-muted hover:text-text'}"
				>
					{item.label}
					{#if item.count !== undefined}<span class="text-xs tabular-nums opacity-70"
							>{item.count}</span
						>{/if}
				</a>
			</li>
		{/each}
	</ul>
</nav>
