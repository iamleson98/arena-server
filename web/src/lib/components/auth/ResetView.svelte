<script lang="ts">
	import { enhance } from '$app/forms';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.js';
	import { createLinkToken } from '#lib/features/auth/link-token.svelte.js';
	import { authMessages } from '#lib/features/auth/messages.js';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { emailOnlySchema, newPasswordSchema } from '#lib/schemas/auth.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import AuthPanel from './AuthPanel.svelte';
	import PanelSkeleton from './PanelSkeleton.svelte';

	// `/reset`: asks for the sign-in email and mails a link (the same answer whether or not the
	// address has an account); the link opens `/reset#<token>` to choose a new password, which
	// signs out every device.
	const { t, localized } = useI18n();
	const me = useMe();
	const link = createLinkToken();
	const messages = authMessages(t);
	const requestForm = createSuiForm(emailOnlySchema(messages), { initialValues: { email: '' } });
	const finishForm = createSuiForm(newPasswordSchema(messages), {
		initialValues: { password: '', confirm: '' }
	});

	let sentTo = $state<string | null>(null);
	let done = $state(false);

	// a refused link (expired, used): back to asking for a new one
	const restart = (): void => {
		link.drop();
		sentTo = null;
	};
</script>

{#if !link.read}
	<AuthPanel title={t('auth.reset.title')}><PanelSkeleton /></AuthPanel>
{:else if done}
	<AuthPanel title={t('auth.reset.newTitle')} testid="reset-done">
		<Alert>
			<AlertDescription>
				<p>{t('auth.reset.done')}</p>
				<a class="mt-2 inline-block underline" href={localized('/signin')}
					>{t('auth.signIn')}</a
				>
			</AlertDescription>
		</Alert>
	</AuthPanel>
{:else if link.value}
	{@const token = link.value}
	<AuthPanel
		title={t('auth.reset.newTitle')}
		intro={t('auth.reset.newIntro')}
		testid="reset-finish"
	>
		<SuiForm
			form={finishForm}
			method="POST"
			action="?/finish"
			showFormErrors
			formErrorTitle={t('auth.form.problem')}
			class="grid gap-4"
			{@attach suiEnhance(finishForm, enhance, {
				invalidateAll: false,
				onsuccess: () => {
					done = true;
					void me.load();
				}
			})}
		>
			<input type="hidden" name="token" value={token} />
			<SuiInput
				field={finishForm.fields.password}
				type="password"
				label={t('auth.f.newPassword')}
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
				{t('auth.reset.newSubmit')}
			</SuiButton>
		</SuiForm>
		{#if finishForm.external['']?.length}
			<SuiButton variant="ghost" class="mt-3 min-h-11" onclick={restart}>
				{t('auth.reset.title')}
			</SuiButton>
		{/if}
	</AuthPanel>
{:else}
	<AuthPanel title={t('auth.reset.title')} intro={t('auth.reset.intro')} testid="reset">
		{#if sentTo !== null}
			<Alert data-testid="reset-sent">
				<AlertTitle>{t('auth.signup.sentTitle')}</AlertTitle>
				<AlertDescription>{t('auth.reset.sentBody', { email: sentTo })}</AlertDescription>
			</Alert>
		{:else}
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
					{t('auth.reset.submit')}
				</SuiButton>
			</SuiForm>
		{/if}
		<p class="mt-5 text-sm">
			<a class="underline" href={localized('/signin')}>{t('auth.signIn')}</a>
		</p>
	</AuthPanel>
{/if}
