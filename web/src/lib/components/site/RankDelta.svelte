<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';

	let { delta }: { delta: number | null } = $props();
	const { t } = useI18n();
</script>

{#if delta !== null}
	<span
		class="inline-flex items-center gap-0.5 text-xs leading-4 font-bold tabular-nums"
		style="color: {delta > 0
			? 'var(--ok-t)'
			: delta < 0
				? 'var(--bad-t)'
				: 'var(--text-muted)'}"
	>
		<span class="text-[9px]" aria-hidden="true">{delta > 0 ? '▲' : delta < 0 ? '▼' : '–'}</span>
		<span aria-hidden="true">{delta === 0 ? '' : Math.abs(delta)}</span>
		<span class="sr-only">
			{delta > 0
				? t('site.delta.up', { n: delta })
				: delta < 0
					? t('site.delta.down', { n: -delta })
					: t('site.delta.same')}
		</span>
	</span>
{/if}
