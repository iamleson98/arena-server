<script lang="ts">
	import type { Snippet } from 'svelte';

	let { id, title, children }: { id: string; title: string; children?: Snippet } = $props();
</script>

<div class="mb-3.5 flex items-center justify-between gap-3">
	<h2 {id} class="text-text">{title}</h2>
	{@render children?.()}
</div>
