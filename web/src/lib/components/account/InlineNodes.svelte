<script lang="ts">
	import type { Inline } from '#lib/features/rules/markdown.js';
	import Self from './InlineNodes.svelte';

	// Renders the parsed inline tree with plain elements: text is always a text node, so nothing
	// the rules contain can become markup.
	let { nodes }: { nodes: Inline[] } = $props();
</script>

{#each nodes as node, i (i)}
	{#if node.t === 'text'}{node.v}
	{:else if node.t === 'strong'}<strong><Self nodes={node.c} /></strong>
	{:else if node.t === 'em'}<em><Self nodes={node.c} /></em>
	{:else if node.t === 'code'}<code>{node.v}</code>
	{:else if node.t === 'link'}<a
			href={node.href}
			rel="noopener noreferrer nofollow"
			target="_blank"><Self nodes={node.c} /></a
		>
	{/if}
{/each}
