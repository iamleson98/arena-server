<script lang="ts">
	import { enhance } from '$app/forms';
	import { z } from 'zod';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { createLinkToken } from '#lib/features/auth/link-token.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import AuthPanel from './AuthPanel.svelte';
	import PanelSkeleton from './PanelSkeleton.svelte';

	// `/verify#<token>`: confirms a new sign-in email. One button, never an automatic submit, so
	// a mail scanner that opens the link does not use it up.
	const { t, localized } = useI18n();
	const link = createLinkToken();
	const form = createSuiForm(z.object({}));

	let done = $state(false);
</script>

<AuthPanel title={t('auth.verify.title')} testid="verify">
	{#if !link.read}
		<PanelSkeleton />
	{:else if done}
		<Alert data-testid="verify-done">
			<AlertDescription>
				<p>{t('auth.verify.done')}</p>
				<a class="mt-2 inline-block underline" href={localized('/me')}
					>{t('auth.signin.toMe')}</a
				>
			</AlertDescription>
		</Alert>
	{:else if link.value}
		<p class="text-text-muted mb-4">{t('auth.verify.intro')}</p>
		<SuiForm
			{form}
			method="POST"
			showFormErrors
			formErrorTitle={t('auth.form.problem')}
			{@attach suiEnhance(form, enhance, {
				invalidateAll: false,
				onsuccess: () => {
					done = true;
				}
			})}
		>
			<input type="hidden" name="token" value={link.value} />
			<SuiButton type="submit" size="lg" class="min-h-11 w-full" loading={form.isSubmitting}>
				{t('auth.verify.submit')}
			</SuiButton>
		</SuiForm>
	{:else}
		<Alert data-testid="verify-missing">
			<AlertDescription>{t('auth.verify.missing')}</AlertDescription>
		</Alert>
	{/if}
</AuthPanel>
