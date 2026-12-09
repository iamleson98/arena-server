<script lang="ts">
	import InfoIcon from '@lucide/svelte/icons/info';
	import { coarseAge } from '#lib/features/time.js';
	import { useI18n } from '#lib/i18n/index.js';

	// The page's mirror is late: its sync job missed three of its runs (server health at render).
	let { mirror }: { mirror: { stale: boolean; lagMs: number | null } | null } = $props();
	const { t } = useI18n();

	const text = $derived.by(() => {
		if (!mirror?.stale) return null;
		const age = mirror.lagMs === null ? null : coarseAge(mirror.lagMs);
		return age ? t(`site.stale.${age.unit}`, { n: age.count }) : t('site.stale.unknown');
	});
</script>

{#if text}
	<p
		class="flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm leading-5"
		style="background: color-mix(in srgb, var(--warn) 16%, var(--bg)); border: 1px solid var(--warn)"
		role="status"
		data-testid="mirror-stale"
	>
		<InfoIcon class="size-5 flex-none" style="color: var(--warn-t)" aria-hidden="true" />
		<span>{text}</span>
	</p>
{/if}
