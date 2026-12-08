<script lang="ts">
	import { enhance } from '$app/forms';
	import { onDestroy, onMount } from 'svelte';
	import { z } from 'zod';
	import SignOut from '#lib/components/account/SignOut.svelte';
	import StateBlock from '#lib/components/account/StateBlock.svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { probeSignedIn } from '#lib/features/account/client.js';
	import { fetchAccount } from '#lib/features/auth/client.js';
	import { authMessages } from '#lib/features/auth/messages.js';
	import type { AccountInfo } from '#lib/features/auth/types.js';
	import { useI18n } from '#lib/i18n/index.js';
	import {
		changeEmailSchema,
		changePasswordSchema,
		currentPasswordSchema
	} from '#lib/schemas/auth.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import GoogleButton from './GoogleButton.svelte';

	// The account part of `/me`: display name, sign-in email, password, linked Google, the
	// guardian's consent (under 18) and the signed-in devices. The page is anonymous HTML; the
	// account comes from `/api/me/account` after load. Signed out, this part shows nothing (the
	// page above asks to sign in). Linking Google needs the password entered again: the server
	// says for how many seconds that holds, counted here on the monotonic clock.
	let { googleEnabled }: { googleEnabled: boolean } = $props();

	const { t, localized } = useI18n();
	const messages = authMessages(t);
	const emailForm = createSuiForm(changeEmailSchema(messages), {
		initialValues: { newEmail: '', currentPassword: '' }
	});
	const passwordForm = createSuiForm(changePasswordSchema(messages), {
		initialValues: { currentPassword: '', password: '', confirm: '' }
	});
	const reauthForm = createSuiForm(currentPasswordSchema(messages), {
		initialValues: { currentPassword: '' }
	});
	const unlinkForm = createSuiForm(currentPasswordSchema(messages), {
		initialValues: { currentPassword: '' }
	});
	const guardianForm = createSuiForm(z.object({}));

	let status = $state<'loading' | 'error' | 'ready' | 'signed-out'>('loading');
	let account = $state<AccountInfo | null>(null);
	let emailSentTo = $state<string | null>(null);
	let passwordChanged = $state(false);
	let googleUnlinked = $state(false);
	let guardianSent = $state(false);
	let reauthOpen = $state(false);
	let reauthTimer: ReturnType<typeof setTimeout> | undefined;

	/** The `reauth` action's answer: how long the Google link may start, in seconds. */
	const reauthSecondsOf = (data: unknown): number =>
		typeof data === 'object' &&
		data !== null &&
		'reauthSeconds' in data &&
		typeof data.reauthSeconds === 'number'
			? data.reauthSeconds
			: 0;

	/** The Google link may start for `seconds` more (the server's answer, not the device clock). */
	function openReauth(seconds: number): void {
		clearTimeout(reauthTimer);
		reauthOpen = seconds > 0;
		if (reauthOpen) {
			reauthTimer = setTimeout(() => {
				reauthOpen = false;
			}, seconds * 1000);
		}
	}

	async function load(): Promise<void> {
		// the always-200 probe first: a signed-out visit asks nothing that answers 401
		if (account === null && (await probeSignedIn()) === false) {
			status = 'signed-out';
			return;
		}
		const result = await fetchAccount();
		if (result.kind === 'ok') {
			account = result.account;
			openReauth(result.account.reauthSeconds);
			status = 'ready';
		} else {
			account = null;
			status = result.kind === 'unauthenticated' ? 'signed-out' : 'error';
		}
	}

	onMount(() => void load());
	onDestroy(() => clearTimeout(reauthTimer));
</script>

{#if status !== 'signed-out'}
	<section class="mt-8" aria-labelledby="account-title" data-testid="account-settings">
		<h2 id="account-title" class="text-text mb-4 text-xl">{t('auth.me.title')}</h2>
		<StateBlock
			state={status === 'loading' ? 'loading' : status === 'error' ? 'error' : 'ready'}
			onretry={() => {
				status = 'loading';
				void load();
			}}
		>
			{#snippet skeleton()}
				<div class="grid gap-4 lg:grid-cols-2">
					<SuiSkeleton class="h-32 w-full rounded-(--radius-card)" />
					<SuiSkeleton class="h-32 w-full rounded-(--radius-card)" />
				</div>
			{/snippet}

			{#if account}
				<div class="grid gap-4 lg:grid-cols-2">
					<div
						style="box-shadow: var(--shadow-card)"
						class="bg-surface border-border grid rounded-(--radius-card) border p-5 content-start gap-2"
						data-testid="account-name"
					>
						<h3 class="text-text text-base">{t('auth.me.name')}</h3>
						<p class="text-text text-lg font-semibold">{account.displayName}</p>
						<p class="text-text-muted text-sm">{t('auth.me.nameNote')}</p>
					</div>

					<div
						style="box-shadow: var(--shadow-card)"
						class="bg-surface border-border grid rounded-(--radius-card) border p-5 content-start gap-3"
						data-testid="account-email"
					>
						<h3 class="text-text text-base">{t('auth.me.email')}</h3>
						{#if account.email}
							<p class="text-text flex flex-wrap items-center gap-2">
								<span class="min-w-0 break-all">{account.email}</span>
								<Badge variant="secondary">{t('auth.me.verified')}</Badge>
							</p>
							{#if emailSentTo !== null}
								<Alert>
									<AlertDescription>
										{t('auth.me.changeEmailSent', { email: emailSentTo })}
									</AlertDescription>
								</Alert>
							{:else}
								<SuiForm
									form={emailForm}
									method="POST"
									action="?/changeEmail"
									showFormErrors
									formErrorTitle={t('auth.form.problem')}
									class="grid gap-3"
									{@attach suiEnhance(emailForm, enhance, {
										invalidateAll: false,
										onsuccess: () => {
											emailSentTo = emailForm.values.newEmail.trim();
											emailForm.reset();
										}
									})}
								>
									<SuiInput
										field={emailForm.fields.newEmail}
										type="email"
										label={t('auth.f.newEmail')}
										autocomplete="email"
										required
									/>
									<SuiInput
										field={emailForm.fields.currentPassword}
										type="password"
										label={t('auth.f.currentPassword')}
										autocomplete="current-password"
										required
									/>
									<SuiButton
										type="submit"
										variant="outline"
										class="min-h-11"
										loading={emailForm.isSubmitting}
									>
										{t('auth.me.changeEmailSubmit')}
									</SuiButton>
								</SuiForm>
							{/if}
						{:else}
							<p class="text-text-muted">{t('auth.me.googleOnly')}</p>
						{/if}
					</div>

					<div
						style="box-shadow: var(--shadow-card)"
						class="bg-surface border-border grid rounded-(--radius-card) border p-5 content-start gap-3"
						data-testid="account-password"
					>
						<h3 class="text-text text-base">{t('auth.me.password')}</h3>
						{#if !account.hasPassword}
							<p class="text-text-muted">{t('auth.me.googleOnly')}</p>
						{:else}
							{#if passwordChanged}
								<Alert>
									<AlertDescription
										>{t('auth.me.passwordChanged')}</AlertDescription
									>
								</Alert>
							{/if}
							<SuiForm
								form={passwordForm}
								method="POST"
								action="?/changePassword"
								showFormErrors
								formErrorTitle={t('auth.form.problem')}
								class="grid gap-3"
								{@attach suiEnhance(passwordForm, enhance, {
									invalidateAll: false,
									reset: true,
									onsuccess: () => {
										passwordChanged = true;
									}
								})}
							>
								<SuiInput
									field={passwordForm.fields.currentPassword}
									type="password"
									label={t('auth.f.currentPassword')}
									autocomplete="current-password"
									required
								/>
								<SuiInput
									field={passwordForm.fields.password}
									type="password"
									label={t('auth.f.newPassword')}
									subText={t('auth.f.passwordHint')}
									autocomplete="new-password"
									required
								/>
								<SuiInput
									field={passwordForm.fields.confirm}
									type="password"
									label={t('auth.f.confirm')}
									autocomplete="new-password"
									required
								/>
								<SuiButton
									type="submit"
									variant="outline"
									class="min-h-11"
									loading={passwordForm.isSubmitting}
								>
									{t('auth.me.changePassword')}
								</SuiButton>
							</SuiForm>
						{/if}
					</div>

					<div class="grid content-start gap-4">
						<div
							style="box-shadow: var(--shadow-card)"
							class="bg-surface border-border grid rounded-(--radius-card) border p-5 content-start gap-3"
							data-testid="account-google"
						>
							<h3 class="text-text text-base">{t('auth.me.google')}</h3>
							{#if googleUnlinked}
								<Alert>
									<AlertDescription
										>{t('auth.me.googleUnlinked')}</AlertDescription
									>
								</Alert>
							{/if}
							{#if account.google}
								<p class="text-text break-all">
									{t('auth.me.googleLinked', {
										email: account.google.email ?? ''
									})}
								</p>
								{#if account.hasPassword}
									<p class="text-text-muted text-sm">
										{t('auth.me.googleUnlinkNote')}
									</p>
									<SuiForm
										form={unlinkForm}
										method="POST"
										action="?/unlinkGoogle"
										showFormErrors
										formErrorTitle={t('auth.form.problem')}
										class="grid gap-3"
										{@attach suiEnhance(unlinkForm, enhance, {
											invalidateAll: false,
											reset: true,
											onsuccess: () => {
												googleUnlinked = true;
												void load();
											}
										})}
									>
										<SuiInput
											field={unlinkForm.fields.currentPassword}
											type="password"
											label={t('auth.f.currentPassword')}
											autocomplete="current-password"
											required
										/>
										<SuiButton
											type="submit"
											variant="outline"
											class="min-h-11"
											loading={unlinkForm.isSubmitting}
										>
											{t('auth.me.googleUnlink')}
										</SuiButton>
									</SuiForm>
								{:else}
									<p class="text-text-muted text-sm">
										{t('auth.me.googleOnlyMethod')}
									</p>
								{/if}
							{:else}
								<p class="text-text-muted">{t('auth.me.googleNone')}</p>
								{#if googleEnabled && reauthOpen}
									<Alert>
										<AlertDescription
											>{t('auth.me.reauthDone')}</AlertDescription
										>
									</Alert>
									<GoogleButton
										returnTo={localized('/me')}
										link
										label={t('auth.me.googleLink')}
									/>
								{:else if googleEnabled}
									<p class="text-text-muted text-sm">{t('auth.me.reauthNote')}</p>
									<SuiForm
										form={reauthForm}
										method="POST"
										action="?/reauth"
										showFormErrors
										formErrorTitle={t('auth.form.problem')}
										class="grid gap-3"
										{@attach suiEnhance(reauthForm, enhance, {
											invalidateAll: false,
											reset: true,
											onsuccess: (result) => {
												openReauth(reauthSecondsOf(result.data));
											}
										})}
									>
										<SuiInput
											field={reauthForm.fields.currentPassword}
											type="password"
											label={t('auth.f.currentPassword')}
											autocomplete="current-password"
											required
										/>
										<SuiButton
											type="submit"
											variant="outline"
											class="min-h-11"
											loading={reauthForm.isSubmitting}
										>
											{t('auth.me.reauthSubmit')}
										</SuiButton>
									</SuiForm>
								{/if}
							{/if}
						</div>

						{#if account.guardian}
							<div
								style="box-shadow: var(--shadow-card)"
								class="bg-surface border-border grid rounded-(--radius-card) border p-5 content-start gap-3"
								data-testid="account-guardian"
							>
								<h3 class="text-text text-base">{t('auth.me.guardian')}</h3>
								{#if account.guardian.pending}
									<p class="text-text flex flex-wrap items-center gap-2">
										<Badge variant="outline"
											>{t('auth.me.guardianBadgePending')}</Badge
										>
									</p>
									<p class="text-text-muted text-sm break-words">
										{t('auth.me.guardianPending', {
											name: account.guardian.name,
											email: account.guardian.email
										})}
									</p>
									{#if guardianSent}
										<Alert>
											<AlertDescription>
												{t('auth.me.guardianSent', {
													email: account.guardian.email
												})}
											</AlertDescription>
										</Alert>
									{:else}
										<SuiForm
											form={guardianForm}
											method="POST"
											action="?/resendGuardian"
											showFormErrors
											formErrorTitle={t('auth.form.problem')}
											{@attach suiEnhance(guardianForm, enhance, {
												invalidateAll: false,
												onsuccess: () => {
													guardianSent = true;
												}
											})}
										>
											<SuiButton
												type="submit"
												variant="outline"
												class="min-h-11 w-full"
												loading={guardianForm.isSubmitting}
											>
												{t('auth.me.guardianResend')}
											</SuiButton>
										</SuiForm>
									{/if}
								{:else}
									<p class="text-text flex flex-wrap items-center gap-2">
										<span>
											{t('auth.me.guardianDone', {
												name: account.guardian.name
											})}
										</span>
										<Badge variant="secondary">{t('auth.me.verified')}</Badge>
									</p>
								{/if}
							</div>
						{/if}

						<div
							style="box-shadow: var(--shadow-card)"
							class="bg-surface border-border grid rounded-(--radius-card) border p-5 content-start gap-3"
							data-testid="account-sessions"
						>
							<h3 class="text-text text-base">{t('auth.me.sessions')}</h3>
							<p class="text-text-muted text-sm">{t('auth.me.sessionsNote')}</p>
							<SignOut returnTo={localized('/')} />
						</div>
					</div>
				</div>
			{/if}
		</StateBlock>
	</section>
{/if}
