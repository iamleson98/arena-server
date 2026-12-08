<script lang="ts">
	import type { PublicSponsor } from '#lib/server/sponsors/service.js';

	let {
		sponsor,
		width,
		height,
		class: className = ''
	}: { sponsor: PublicSponsor; width: number; height: number; class?: string } = $props();
</script>

<span class="s-plate {className}" style="width:{width}px;height:{height}px">
	{#if sponsor.logoUrl}
		<img
			src={sponsor.logoUrl}
			alt={sponsor.name}
			loading="lazy"
			decoding="async"
			{width}
			{height}
			class="size-full object-contain p-1.5"
		/>
	{:else}
		<span class="text-sm font-bold text-slate-700">{sponsor.name}</span>
	{/if}
</span>
