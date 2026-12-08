<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { PublicSponsor } from '#lib/server/sponsors/service.js';

	let {
		sponsor,
		class: className = '',
		children
	}: { sponsor: PublicSponsor; class?: string; children: Snippet } = $props();
</script>

<a href={sponsor.href} target="_blank" rel="sponsored noopener noreferrer" class={className}>
	{@render children()}
</a>
