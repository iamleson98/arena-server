<script lang="ts">
	import type { Block } from '#lib/features/rules/markdown.js';
	import InlineNodes from './InlineNodes.svelte';

	// The Official Rules text as a document: headings carry anchors, lists are real lists.
	let { blocks }: { blocks: Block[] } = $props();
</script>

<div class="rules-body">
	{#each blocks as block, i (i)}
		{#if block.t === 'heading'}
			{#if block.level === 2}
				<h2 id={block.id}><InlineNodes nodes={block.c} /></h2>
			{:else if block.level === 3}
				<h3 id={block.id}><InlineNodes nodes={block.c} /></h3>
			{:else}
				<h4 id={block.id}><InlineNodes nodes={block.c} /></h4>
			{/if}
		{:else if block.t === 'p'}
			<p><InlineNodes nodes={block.c} /></p>
		{:else if block.t === 'ul'}
			<ul>
				{#each block.items as item, j (j)}<li><InlineNodes nodes={item} /></li>{/each}
			</ul>
		{:else if block.t === 'ol'}
			<ol>
				{#each block.items as item, j (j)}<li><InlineNodes nodes={item} /></li>{/each}
			</ol>
		{:else if block.t === 'quote'}
			<blockquote><InlineNodes nodes={block.c} /></blockquote>
		{:else}
			<hr />
		{/if}
	{/each}
</div>

<style>
	.rules-body {
		overflow-wrap: anywhere;
		line-height: 1.6;
	}
	.rules-body :global(h2) {
		margin-top: 1.5em;
		margin-bottom: 0.4em;
		font-size: 1.25rem;
		font-weight: 700;
		color: var(--text);
		scroll-margin-top: 5rem;
	}
	.rules-body :global(h3) {
		margin-top: 1.2em;
		margin-bottom: 0.3em;
		font-size: 1.05rem;
		font-weight: 700;
		color: var(--text);
		scroll-margin-top: 5rem;
	}
	.rules-body :global(h4) {
		margin-top: 1em;
		font-weight: 600;
		color: var(--text);
	}
	.rules-body :global(h2:first-child) {
		margin-top: 0;
	}
	p,
	ul,
	ol,
	blockquote {
		margin-bottom: 0.8em;
		color: var(--text-muted);
	}
	ul,
	ol {
		padding-left: 1.4em;
	}
	ul {
		list-style: disc;
	}
	ol {
		list-style: decimal;
	}
	li {
		margin-bottom: 0.25em;
	}
	blockquote {
		border-left: 3px solid var(--border);
		padding-left: 0.9em;
	}
	hr {
		margin-block: 1.2em;
		border-color: var(--border);
	}
	.rules-body :global(a) {
		color: var(--text);
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	.rules-body :global(code) {
		border-radius: 6px;
		background: var(--surface-2);
		padding: 0.05em 0.35em;
		font-size: 0.9em;
	}
	.rules-body :global(strong) {
		color: var(--text);
	}
</style>
