<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		title,
		description,
		actions
	}: { title: string; description?: string; actions?: Snippet } = $props();
</script>

<div class="mb-6 flex flex-wrap items-start justify-between gap-3">
	<div class="min-w-0">
		<h1 class="text-text">{title}</h1>
		{#if description}<p class="text-text-muted mt-1 max-w-[60ch] text-sm">{description}</p>{/if}
	</div>
	{#if actions}<div class="flex flex-wrap items-center gap-2">{@render actions()}</div>{/if}
</div>
