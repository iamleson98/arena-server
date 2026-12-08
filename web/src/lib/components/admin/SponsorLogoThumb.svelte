<script lang="ts">
	let {
		logo,
		name,
		width = 64,
		height = 40
	}: {
		logo: { hash: string; ext: string } | null;
		name: string;
		width?: number;
		height?: number;
	} = $props();
</script>

<span class="s-plate flex-none" style="width:{width}px;height:{height}px">
	{#if logo}
		<img
			src="/media/sponsors/{logo.hash}.{logo.ext}"
			alt=""
			{width}
			{height}
			loading="lazy"
			decoding="async"
			class="size-full object-contain p-1"
		/>
	{:else}
		<span class="px-1 text-center text-[10px] leading-tight font-bold text-slate-700"
			>{name.slice(0, 12)}</span
		>
	{/if}
</span>
