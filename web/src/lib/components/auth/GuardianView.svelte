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

	// `/guardian#<token>`: a parent or guardian confirms their consent for a player under 18. The
	// text they agree to is shown first; one button, never an automatic submit, so a mail scanner
	// that opens the link does not give the consent.
	const { t, localized } = useI18n();
	const link = createLinkToken();
	const form = createSuiForm(z.object({}));

	let done = $state(false);
</script>

<AuthPanel title={t('auth.guardian.title')} testid="guardian">
	{#if !link.read}
		<PanelSkeleton />
	{:else if done}
		<Alert data-testid="guardian-done">
			<AlertDescription>{t('auth.guardian.done')}</AlertDescription>
		</Alert>
	{:else if link.value}
		<div class="text-text mb-4 grid gap-3">
			<p>{t('auth.guardian.intro')}</p>
			<p class="border-border rounded-(--radius-card) border p-4">
				{t('auth.guardian.consentText')}
			</p>
			<a class="text-sm underline" href={localized('/rules')} target="_blank" rel="noopener">
				{t('auth.f.rulesLink')}
			</a>
		</div>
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
				{t('auth.guardian.submit')}
			</SuiButton>
		</SuiForm>
	{:else}
		<Alert data-testid="guardian-missing">
			<AlertDescription>{t('auth.guardian.missing')}</AlertDescription>
		</Alert>
	{/if}
</AuthPanel>
