<script lang="ts">
	import type { Snippet } from 'svelte';

	// An empty list: one honest sentence and, optionally, the one action that fills it.
	let { text, children }: { text: string; children?: Snippet } = $props();
</script>

<div class="text-text-muted flex flex-col items-start gap-3 py-4 text-sm" data-testid="empty">
	<p>{text}</p>
	{@render children?.()}
</div>
