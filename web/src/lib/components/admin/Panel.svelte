<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		title,
		class: className = '',
		actions,
		children,
		testid
	}: {
		title?: string;
		class?: string;
		actions?: Snippet;
		children: Snippet;
		testid?: string;
	} = $props();
</script>

<section
	class="bg-surface border-border min-w-0 rounded-(--radius-card) border p-4 md:p-5 {className}"
	style="box-shadow: var(--shadow-card)"
	data-testid={testid}
>
	{#if title || actions}
		<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
			{#if title}<h2 class="text-text text-base">{title}</h2>{/if}
			{#if actions}<div class="flex items-center gap-2">{@render actions()}</div>{/if}
		</div>
	{/if}
	{@render children()}
</section>
