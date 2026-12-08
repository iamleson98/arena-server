<script lang="ts">
	import type { Snippet } from 'svelte';

	// The card every account page sits in: a heading, an optional introduction, the content.
	let {
		title,
		intro,
		testid,
		children
	}: { title: string; intro?: string; testid?: string; children: Snippet } = $props();
</script>

<section
	class="bg-surface border-border mx-auto w-full max-w-[30rem] rounded-(--radius-card) border p-6"
	style="box-shadow: var(--shadow-card)"
	data-testid={testid}
>
	<h1 class="text-text text-2xl">{title}</h1>
	{#if intro}<p class="text-text-muted mt-2">{intro}</p>{/if}
	<div class="mt-5">{@render children()}</div>
</section>
