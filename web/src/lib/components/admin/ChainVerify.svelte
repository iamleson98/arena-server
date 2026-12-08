<script lang="ts">
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import { adminEnhance } from '#lib/admin/adminEnhance.js';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.js';
	import { Progress } from '#lib/components/ui/progress/index.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { formatInt } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import type { enhance } from '$app/forms';
	import { tick } from 'svelte';

	type Step = {
		ok: true;
		checked: number;
		nextAfterSeq: number | null;
		bad: { seq: number; reason: string } | null;
	};
	type Verdict = { ok: true } | { ok: false; seq: number; reason: string } | { cancelled: true };

	/**
	 * "Verify hash chain": the server checks 500 rows per request and answers where the next step
	 * starts; this form sends that step again until the log ends, a row fails, or the person stops.
	 * Each step is a form post the person started (a bounded loop, never a poll).
	 */
	let { lastSeq }: { lastSeq: number } = $props();
	const { t, locale } = useI18n();

	type SubmitFunction = NonNullable<Parameters<typeof enhance>[1]>;

	let formEl = $state<HTMLFormElement | null>(null);
	let afterSeq = $state(0);
	let running = $state(false);
	let checked = $state(0);
	let verdict = $state<Verdict | null>(null);
	let error = $state<string | null>(null);
	let stop = false;

	function start() {
		afterSeq = 0;
		checked = 0;
		verdict = null;
		error = null;
		stop = false;
		formEl?.requestSubmit();
	}

	const submit: SubmitFunction = () => {
		// also the send that follows a step-up: the walk goes on from where it stopped
		running = true;
		error = null;
		return async ({ result }) => {
			if (result.type === 'error' || result.type === 'failure') {
				running = false;
				error =
					(result.type === 'error'
						? (result.error as { message?: string } | undefined)?.message
						: (result.data as { message?: string } | undefined)?.message) ?? '';
				return;
			}
			if (result.type !== 'success') return;
			const step = result.data as Step;
			checked += step.checked;
			if (step.bad) {
				running = false;
				verdict = { ok: false, seq: step.bad.seq, reason: step.bad.reason };
			} else if (stop) {
				running = false;
				verdict = { cancelled: true };
			} else if (step.nextAfterSeq === null) {
				running = false;
				verdict = { ok: true };
			} else {
				afterSeq = step.nextAfterSeq;
				// the next step once the form carries the new start
				await tick();
				formEl?.requestSubmit();
			}
		};
	};

	const percent = $derived(
		lastSeq > 0 ? Math.min(100, Math.round((checked / lastSeq) * 100)) : 0
	);
</script>

<form
	bind:this={formEl}
	method="POST"
	action={actionUrl('verify', locale)}
	use:adminEnhance={submit}
	class="grid gap-3"
	data-testid="chain-verify"
>
	<input type="hidden" name="afterSeq" value={afterSeq} />
	<div class="flex flex-wrap items-center gap-2">
		<SuiButton
			type="button"
			variant="outline"
			startIcon={ShieldCheckIcon}
			loading={running}
			onclick={start}
			data-testid="verify-chain"
		>
			{t('admin.audit.verify.button')}
		</SuiButton>
		{#if running}
			<SuiButton type="button" variant="ghost" onclick={() => (stop = true)}>
				{t('admin.audit.verify.stop')}
			</SuiButton>
		{/if}
	</div>

	{#if running || checked > 0 || verdict}
		<div class="grid gap-1" aria-live="off">
			<Progress value={percent} max={100} aria-label={t('admin.audit.verify.progress')} />
			<p class="text-text-muted text-xs tabular-nums" data-testid="verify-progress">
				{t('admin.audit.verify.checked', {
					n: formatInt(checked, locale),
					total: formatInt(lastSeq, locale)
				})}
			</p>
		</div>
	{/if}

	{#if error !== null}
		<Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
	{/if}
	{#if verdict}
		<div role="status" data-testid="verify-result">
			{#if 'cancelled' in verdict}
				<Alert
					><AlertDescription
						>{t('admin.audit.verify.cancelled', {
							n: formatInt(checked, locale)
						})}</AlertDescription
					></Alert
				>
			{:else if verdict.ok}
				<Alert>
					<AlertTitle>{t('admin.audit.verify.ok')}</AlertTitle>
					<AlertDescription
						>{t('admin.audit.verify.okBody', {
							n: formatInt(checked, locale)
						})}</AlertDescription
					>
				</Alert>
			{:else}
				<Alert variant="destructive">
					<AlertTitle>{t('admin.audit.verify.bad')}</AlertTitle>
					<AlertDescription>
						{t(
							verdict.reason === 'hash'
								? 'admin.audit.verify.badHash'
								: 'admin.audit.verify.badLink',
							{ seq: verdict.seq }
						)}
					</AlertDescription>
				</Alert>
			{/if}
		</div>
	{/if}
</form>
