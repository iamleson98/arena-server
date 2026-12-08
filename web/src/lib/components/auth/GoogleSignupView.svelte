<script lang="ts">
	import { enhance } from '$app/forms';
	import { authMessages } from '#lib/features/auth/messages.js';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { googleSignupSchema } from '#lib/schemas/auth.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import AuthPanel from './AuthPanel.svelte';
	import ProfileFields from './ProfileFields.svelte';

	// `/signup/google`: a Google account new to the portal chooses its display name (never the
	// Google name), gives its date of birth and accepts the rules. The pending sign-up is held
	// in a short-lived cookie the server reads on submit; the page itself is the same for all.
	const { t, localized } = useI18n();
	const me = useMe();
	const form = createSuiForm(googleSignupSchema(authMessages(t)), {
		initialValues: {
			displayName: '',
			birthDate: '',
			guardianName: '',
			guardianEmail: '',
			acceptRules: false
		}
	});
</script>

<AuthPanel
	title={t('auth.signup.googleTitle')}
	intro={t('auth.signup.googleIntro')}
	testid="signup-google"
>
	<SuiForm
		{form}
		method="POST"
		showFormErrors
		formErrorTitle={t('auth.form.problem')}
		class="grid gap-4"
		{@attach suiEnhance(form, enhance, { onsuccess: () => void me.load() })}
	>
		<ProfileFields
			displayName={form.fields.displayName}
			birthDate={form.fields.birthDate}
			guardianName={form.fields.guardianName}
			guardianEmail={form.fields.guardianEmail}
			acceptRules={form.fields.acceptRules}
		/>
		<SuiButton type="submit" size="lg" class="min-h-11" loading={form.isSubmitting}>
			{t('auth.signup.finishSubmit')}
		</SuiButton>
	</SuiForm>
	{#if form.external['']?.length}
		<a class="mt-4 inline-block text-sm underline" href={localized('/signin')}>
			{t('auth.signup.restart')}
		</a>
	{/if}
</AuthPanel>
