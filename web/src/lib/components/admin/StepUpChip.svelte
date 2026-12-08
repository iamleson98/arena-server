<script lang="ts">
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import { formatClock, stepUpRemaining } from '#lib/features/admin/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { serverNowAt } from '#lib/features/time.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	/**
	 * The step-up status: verified for m:ss, or not verified with a "Verify now" button. The server
	 * sends `until` and its own `serverNow` once per page; the countdown then runs on the monotonic
	 * clock, with no request at all (the device clock never decides, and nothing polls).
	 */
	let {
		until,
		serverNow,
		onverify
	}: { until: number | null; serverNow: number; onverify?: () => void } = $props();
	const { t } = useI18n();

	let remaining = $state(0);
	$effect(() => {
		const anchor = { server: serverNow, perf: performance.now() };
		const tick = () => {
			remaining = stepUpRemaining(until, serverNowAt(anchor, performance.now()));
		};
		tick();
		const timer = setInterval(tick, 1000);
		return () => clearInterval(timer);
	});
	// Before the first tick the server's own value stands in, so the first paint is right.
	const shown = $derived(remaining > 0 ? remaining : stepUpRemaining(until, serverNow));
	const verified = $derived(shown > 0);
</script>

<div class="flex items-center gap-2" data-testid="stepup-chip" data-verified={verified}>
	<span
		class="inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-sm font-semibold {verified
			? 'border-success/40 text-success'
			: 'border-warn/50 text-warn'}"
		role="status"
		aria-live="off"
	>
		{#if verified}
			<ShieldCheckIcon class="size-4" aria-hidden="true" />
			<span>{t('admin.shell.stepUp.verified', { time: formatClock(shown) })}</span>
		{:else}
			<ShieldAlertIcon class="size-4" aria-hidden="true" />
			<span>{t('admin.shell.stepUp.notVerified')}</span>
		{/if}
	</span>
	{#if onverify}
		<SuiButton size="sm" variant={verified ? 'ghost' : 'outline'} onclick={onverify}>
			{t('admin.shell.stepUp.verifyNow')}
		</SuiButton>
	{/if}
</div>
