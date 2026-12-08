<script lang="ts">
	import InfoIcon from '@lucide/svelte/icons/info';
	import { coarseAge } from '#lib/features/time.js';
	import { useSeasonStatus } from '#lib/features/season-status.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();
	const status = useSeasonStatus();

	const open = $derived(status !== null && status.polled && status.stale);
	// Keep the last text while the banner collapses so the content does not vanish mid-animation.
	let text = $state('');
	$effect(() => {
		if (!status || !open) return;
		const age = status.lagMs === null ? null : coarseAge(status.lagMs);
		text = age ? t(`site.stale.${age.unit}`, { n: age.count }) : t('site.stale.unknown');
	});
</script>

<div class="s-collapse" data-open={open} role="status" data-testid="stale-banner">
	<div
		style="background: color-mix(in srgb, var(--warn) 16%, var(--bg)); border-bottom: 1px solid var(--warn)"
	>
		<div
			class="mx-auto flex max-w-[70rem] items-center gap-2.5 px-(--gutter) py-2 text-sm leading-5"
		>
			<InfoIcon class="size-5 flex-none" style="color: var(--warn-t)" aria-hidden="true" />
			<span>{text}</span>
		</div>
	</div>
</div>
