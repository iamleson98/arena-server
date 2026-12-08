<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		class: className = '',
		labelledby,
		children
	}: { class?: string; labelledby?: string; children: Snippet } = $props();
</script>

<section
	aria-labelledby={labelledby}
	class="bg-surface border-border rounded-(--radius-card) border p-4 md:p-5 {className}"
	style="box-shadow: var(--shadow-card)"
>
	{@render children()}
</section>
