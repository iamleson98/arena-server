<script lang="ts">
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { rows = 5, height = 'h-[3.75rem]' }: { rows?: number; height?: string } = $props();
	const { t } = useI18n();
</script>

<div class="flex flex-col gap-1.5" role="status" aria-label={t('site.loading')}>
	{#each Array.from({ length: rows }, (_, i) => i) as i (i)}
		<SuiSkeleton class="{height} w-full rounded-[0.875rem]" />
	{/each}
</div>
