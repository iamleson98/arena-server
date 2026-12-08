<script lang="ts">
	import { deserialize } from '$app/forms';
	import { VERIFY_PATH } from '#lib/admin-paths.js';
	import { adminErrorMessage, type AdminErrorBody } from '#lib/admin/messages.js';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { translate } from '#lib/i18n/index.js';
	import { DEFAULT_LOCALE, type Locale } from '#lib/i18n/locales.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';

	/**
	 * The step-up dialog: shown when an admin request answered `step_up_required` (the hook or
	 * `requireAdmin({ stepUp: true })`). The person types an authenticator code here, it is checked
	 * by `/admin/verify` without leaving the page, and `onverified` runs (`adminEnhance` re-sends
	 * the form; the error page reloads its data). The page behind keeps its form values.
	 * Without JavaScript the link to the verification page (back to `returnTo`) is the way.
	 */
	let {
		returnTo,
		locale = DEFAULT_LOCALE,
		open = $bindable(true),
		onverified,
		onclose
	}: {
		/** Where the verification page returns to: the page the form is on. */
		returnTo: string;
		locale?: Locale;
		open?: boolean;
		onverified?: () => void | Promise<void>;
		onclose?: () => void;
	} = $props();

	const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
	const href = $derived(`${VERIFY_PATH}?${new URLSearchParams({ returnTo, lang: locale })}`);

	let code = $state('');
	let busy = $state(false);
	let message = $state('');

	async function verify(event: SubmitEvent) {
		event.preventDefault();
		if (busy) return;
		busy = true;
		message = '';
		try {
			const body = new FormData();
			body.set('code', code);
			body.set('returnTo', returnTo);
			const response = await fetch(VERIFY_PATH, {
				method: 'POST',
				headers: { 'x-sveltekit-action': 'true' },
				body
			});
			const result = deserialize(await response.text());
			if (result.type === 'redirect') {
				open = false;
				await onverified?.();
				return;
			}
			const failed =
				result.type === 'failure'
					? result.data
					: result.type === 'error'
						? result.error
						: {};
			message = adminErrorMessage(locale, (failed ?? {}) as AdminErrorBody);
			code = '';
		} catch {
			message = adminErrorMessage(locale, { code: 'unavailable' });
		} finally {
			busy = false;
		}
	}
</script>

<Dialog.Root
	bind:open
	onOpenChange={(value) => {
		if (!value) onclose?.();
	}}
>
	<Dialog.Content data-testid="step-up-prompt">
		<Dialog.Header>
			<Dialog.Title>{t('admin.stepUp.prompt.title')}</Dialog.Title>
			<Dialog.Description>{t('admin.stepUp.prompt.body')}</Dialog.Description>
		</Dialog.Header>
		{#if message}
			<Alert variant="destructive" data-testid="step-up-message">
				<AlertDescription>{message}</AlertDescription>
			</Alert>
		{/if}
		<form class="grid gap-4" onsubmit={verify}>
			<SuiInput
				bind:value={code}
				name="code"
				label={t('admin.stepUp.code')}
				subText={t('admin.stepUp.codeHint')}
				inputmode="numeric"
				autocomplete="one-time-code"
				maxlength={7}
				required
			/>
			<div class="flex flex-wrap items-center gap-3">
				<SuiButton type="submit" loading={busy}>{t('admin.stepUp.submit')}</SuiButton>
				<a class="text-text-muted text-sm underline" {href} data-sveltekit-reload>
					{t('admin.stepUp.prompt.openPage')}
				</a>
			</div>
		</form>
	</Dialog.Content>
</Dialog.Root>
