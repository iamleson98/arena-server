<script lang="ts">
	import { enhance } from '$app/forms';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.js';
	import { createLinkToken } from '#lib/features/auth/link-token.svelte.js';
	import { authMessages } from '#lib/features/auth/messages.js';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { emailOnlySchema, signupSchema } from '#lib/schemas/auth.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import AuthPanel from './AuthPanel.svelte';
	import GoogleButton from './GoogleButton.svelte';
	import OrDivider from './OrDivider.svelte';
	import PanelSkeleton from './PanelSkeleton.svelte';
	import ProfileFields from './ProfileFields.svelte';

	// `/signup`: step one asks for the email and mails a link (the same answer whether or not the
	// address has an account); the link opens step two here (`/signup#<token>`): display name,
	// date of birth, rules and a password. Creating the account signs it in.
	let { googleEnabled }: { googleEnabled: boolean } = $props();

	const { t, localized } = useI18n();
	const me = useMe();
	const link = createLinkToken();
	const messages = authMessages(t);
	const requestForm = createSuiForm(emailOnlySchema(messages), { initialValues: { email: '' } });
	const finishForm = createSuiForm(signupSchema(messages), {
		initialValues: {
			displayName: '',
			birthDate: '',
			guardianName: '',
			guardianEmail: '',
			acceptRules: false,
			password: '',
			confirm: ''
		}
	});

	let sentTo = $state<string | null>(null);

	// a refused link (expired, used): back to step one
	const restart = (): void => {
		link.drop();
		sentTo = null;
	};
</script>

{#if !link.read}
	<AuthPanel title={t('auth.signup.title')}><PanelSkeleton /></AuthPanel>
{:else if link.value}
	{@const token = link.value}
	<AuthPanel
		title={t('auth.signup.finishTitle')}
		intro={t('auth.signup.finishIntro')}
		testid="signup-finish"
	>
		<SuiForm
			form={finishForm}
			method="POST"
			action="?/finish"
			showFormErrors
			formErrorTitle={t('auth.form.problem')}
			class="grid gap-4"
			{@attach suiEnhance(finishForm, enhance, { onsuccess: () => void me.load() })}
		>
			<input type="hidden" name="token" value={token} />
			<ProfileFields
				displayName={finishForm.fields.displayName}
				birthDate={finishForm.fields.birthDate}
				guardianName={finishForm.fields.guardianName}
				guardianEmail={finishForm.fields.guardianEmail}
				acceptRules={finishForm.fields.acceptRules}
			/>
			<SuiInput
				field={finishForm.fields.password}
				type="password"
				label={t('auth.f.password')}
				subText={t('auth.f.passwordHint')}
				autocomplete="new-password"
				required
			/>
			<SuiInput
				field={finishForm.fields.confirm}
				type="password"
				label={t('auth.f.confirm')}
				autocomplete="new-password"
				required
			/>
			<SuiButton type="submit" size="lg" class="min-h-11" loading={finishForm.isSubmitting}>
				{t('auth.signup.finishSubmit')}
			</SuiButton>
		</SuiForm>
		{#if finishForm.external['']?.length}
			<SuiButton variant="ghost" class="mt-3 min-h-11" onclick={restart}>
				{t('auth.signup.restart')}
			</SuiButton>
		{/if}
	</AuthPanel>
{:else}
	<AuthPanel title={t('auth.signup.title')} intro={t('auth.signup.intro')} testid="signup">
		{#if sentTo !== null}
			<Alert data-testid="signup-sent">
				<AlertTitle>{t('auth.signup.sentTitle')}</AlertTitle>
				<AlertDescription>{t('auth.signup.sentBody', { email: sentTo })}</AlertDescription>
			</Alert>
		{:else}
			{#if googleEnabled}
				<GoogleButton returnTo={localized('/me')} />
				<OrDivider />
			{/if}
			<SuiForm
				form={requestForm}
				method="POST"
				action="?/request"
				showFormErrors
				formErrorTitle={t('auth.form.problem')}
				class="grid gap-4"
				{@attach suiEnhance(requestForm, enhance, {
					invalidateAll: false,
					onsuccess: () => {
						sentTo = requestForm.values.email.trim();
					}
				})}
			>
				<SuiInput
					field={requestForm.fields.email}
					type="email"
					label={t('auth.f.email')}
					autocomplete="email"
					required
				/>
				<SuiButton
					type="submit"
					size="lg"
					class="min-h-11"
					loading={requestForm.isSubmitting}
				>
					{t('auth.signup.submit')}
				</SuiButton>
			</SuiForm>
		{/if}
		<p class="text-text-muted mt-5 text-sm">
			{t('auth.signup.haveAccount')}
			<a class="text-text underline" href={localized('/signin')}>{t('auth.signIn')}</a>
		</p>
	</AuthPanel>
{/if}
