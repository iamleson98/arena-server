<script lang="ts">
	import InboxIcon from '@lucide/svelte/icons/inbox';
	import type { Snippet } from 'svelte';

	let { message, children }: { message: string; children?: Snippet } = $props();
</script>

<div class="text-text-muted flex flex-col items-center gap-3 px-2 py-6 text-center">
	<InboxIcon class="size-10" strokeWidth={1.5} aria-hidden="true" />
	<p>{message}</p>
	{@render children?.()}
</div>
