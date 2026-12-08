<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';

	let { progress }: { progress: number } = $props();
	const { t } = useI18n();
	const percent = $derived(Math.round(Math.min(1, Math.max(0, progress)) * 100));
</script>

<div class="mt-[1.125rem] max-w-[35rem]">
	<div class="mb-1.5 flex justify-between text-[13px] font-semibold text-white/90">
		<span>{t('site.progress')}</span><span class="tabular-nums">{percent}%</span>
	</div>
	<div
		class="s-prog"
		role="progressbar"
		aria-label={t('site.progress')}
		aria-valuemin={0}
		aria-valuemax={100}
		aria-valuenow={percent}
	>
		<i style="width: {percent}%"></i>
	</div>
</div>
