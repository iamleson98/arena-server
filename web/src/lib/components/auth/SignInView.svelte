<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { authMessages } from '#lib/features/auth/messages.js';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { signInSchema } from '#lib/schemas/auth.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import AuthPanel from './AuthPanel.svelte';
	import GoogleButton from './GoogleButton.svelte';
	import OrDivider from './OrDivider.svelte';

	// `/signin`: Google, or email + password. A success is a redirect to `returnTo` (checked by
	// the server); the top bar then reloads who is signed in.
	let { googleEnabled }: { googleEnabled: boolean } = $props();

	const { t, localized } = useI18n();
	const me = useMe();
	const form = createSuiForm(signInSchema(authMessages(t)), {
		initialValues: { email: '', password: '' }
	});
	const returnTo = $derived(page.url.searchParams.get('returnTo') ?? localized('/me'));
</script>

<AuthPanel title={t('auth.signin.title')} intro={t('auth.signin.intro')} testid="signin">
	{#if me.user}
		<Alert data-testid="signin-already">
			<AlertDescription>
				<p>{t('auth.signin.signedIn', { name: me.user.displayName })}</p>
				<a class="mt-2 inline-block underline" href={localized('/me')}
					>{t('auth.signin.toMe')}</a
				>
			</AlertDescription>
		</Alert>
	{:else}
		{#if googleEnabled}
			<GoogleButton {returnTo} />
			<OrDivider />
		{/if}
		<SuiForm
			{form}
			method="POST"
			showFormErrors
			formErrorTitle={t('auth.form.problem')}
			class="grid gap-4"
			{@attach suiEnhance(form, enhance, { onsuccess: () => void me.load() })}
		>
			<input type="hidden" name="returnTo" value={returnTo} />
			<SuiInput
				field={form.fields.email}
				type="email"
				label={t('auth.f.email')}
				autocomplete="email"
				required
			/>
			<SuiInput
				field={form.fields.password}
				type="password"
				label={t('auth.f.password')}
				autocomplete="current-password"
				required
			/>
			<SuiButton type="submit" size="lg" class="min-h-11" loading={form.isSubmitting}>
				{t('auth.signIn')}
			</SuiButton>
		</SuiForm>
		<div class="mt-5 grid gap-2 text-sm">
			<a class="underline" href={localized('/reset')}>{t('auth.signin.forgot')}</a>
			<p class="text-text-muted">
				{t('auth.signin.noAccount')}
				<a class="text-text underline" href={localized('/signup')}>{t('auth.signUp')}</a>
			</p>
		</div>
	{/if}
</AuthPanel>
