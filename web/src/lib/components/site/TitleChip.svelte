<script lang="ts">
	let { title }: { title: string | null } = $props();
</script>

{#if title}
	<span
		class="bg-surface text-text flex-none rounded-md border px-1.5 text-[10px] leading-[14px] font-extrabold"
		style="border-color: {title.endsWith('M') && title.startsWith('F')
			? 'var(--gold)'
			: 'var(--border)'}">{title}</span
	>
{/if}
