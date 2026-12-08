<script lang="ts">
	import { enhance } from '$app/forms';
	import { onMount } from 'svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { createParticipationQuery } from '#lib/features/account/query.svelte.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { APPEAL_MAX_CHARS, appealSchema, withdrawSchema } from '#lib/schemas/account.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import Deadline from './Deadline.svelte';
	import LoginLink from './LoginLink.svelte';
	import StateBlock from './StateBlock.svelte';

	// `/appeal`: who may appeal and why, the deadline, the form, and the state of an existing appeal.
	const { t, localized } = useI18n();
	const query = createParticipationQuery();

	const form = createSuiForm(
		appealSchema({
			required: t('account.appeal.required'),
			tooLong: t('account.appeal.tooLong')
		}),
		{ initialValues: { text: '' } }
	);
	const withdrawForm = createSuiForm(withdrawSchema);

	onMount(() => void query.refresh());

	const refresh = async (): Promise<void> => {
		form.reset();
		await query.refresh();
	};
	$effect(() => {
		if (query.view?.appeal) withdrawForm.fields.appealId.value = query.view.appeal.id;
	});
	const length = $derived((form.fields.text.value ?? '').length);
</script>

<div class="mt-6">
	<StateBlock
		state={query.state === 'loading' ? 'loading' : query.state === 'error' ? 'error' : 'ready'}
		onretry={() => void query.retry()}
	>
		{#snippet skeleton()}
			<div class="grid gap-4">
				<SuiSkeleton class="h-20 w-full rounded-(--radius-card)" />
				<SuiSkeleton class="h-40 w-full rounded-(--radius-card)" />
			</div>
		{/snippet}

		{#if query.state === 'unauthenticated' || !query.view}
			<div
				class="bg-surface border-border rounded-(--radius-card) border p-6"
				data-testid="appeal-signed-out"
			>
				<p class="text-text-muted">{t('account.appeal.signedOut')}</p>
				<div class="mt-4"><LoginLink returnTo={localized('/appeal')} /></div>
			</div>
		{:else}
			{@const view = query.view}
			{@const existing = view.appeal}
			<p class="text-text-muted">{t('account.appeal.intro')}</p>
			<div class="bg-surface-2 mt-4 rounded-2xl p-4 text-sm">
				<b class="text-text">{t('account.appeal.who.title')}</b>
				<ul class="text-text-muted mt-1 list-disc pl-5">
					<li>{t('account.appeal.who.excluded')}</li>
					<li>{t('account.appeal.who.flagged')}</li>
					<li>{t('account.appeal.who.top')}</li>
				</ul>
			</div>

			{#if view.appealDeadline !== null}
				<div
					class="bg-surface border-border mt-4 rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
				>
					<h2 class="text-text text-base">{t('account.appeal.deadline.title')}</h2>
					<div class="mt-2">
						<Deadline at={view.appealDeadline} serverNow={view.serverNow} />
					</div>
				</div>
			{/if}

			{#if existing}
				<div
					class="bg-surface border-border mt-4 rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
					data-testid="appeal-existing"
				>
					<h2 class="text-text flex flex-wrap items-center gap-2 text-base">
						{t('account.appeal.yours')}
						<Badge variant="secondary">
							{t(`account.appeal.status.${existing.status}` as TranslationKey)}
						</Badge>
					</h2>
					<p class="text-text-muted mt-2 text-sm whitespace-pre-wrap">{existing.text}</p>
					{#if existing.reply}
						<div class="bg-surface-2 mt-3 rounded-2xl p-3 text-sm">
							<b class="text-text">{t('account.appeal.reply')}</b>
							<p class="text-text-muted mt-1 whitespace-pre-wrap">{existing.reply}</p>
						</div>
					{/if}
					{#if existing.status === 'open'}
						<SuiForm
							form={withdrawForm}
							method="POST"
							action="?/withdraw"
							showFormErrors
							formErrorTitle={t('account.form.problem')}
							class="mt-4"
							{@attach suiEnhance(withdrawForm, enhance, {
								invalidateAll: false,
								onsuccess: () => void query.refresh()
							})}
						>
							<input type="hidden" name="appealId" value={existing.id} />
							<SuiButton
								type="submit"
								variant="outline"
								class="min-h-11"
								loading={withdrawForm.isSubmitting}
							>
								{t('account.appeal.withdraw')}
							</SuiButton>
						</SuiForm>
					{/if}
				</div>
			{/if}

			{#if view.appealOpen}
				<div
					class="bg-surface border-border mt-4 rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
				>
					<h2 class="text-text text-base">{t('account.appeal.form.title')}</h2>
					<SuiForm
						{form}
						method="POST"
						action="?/appeal"
						showFormErrors
						formErrorTitle={t('account.form.problem')}
						class="mt-3 grid gap-3"
						{@attach suiEnhance(form, enhance, {
							invalidateAll: false,
							onsuccess: refresh
						})}
					>
						<SuiTextarea
							field={form.fields.text}
							label={t('account.appeal.form.label')}
							subText={t('account.appeal.form.hint')}
							rows={7}
							required
						/>
						<p class="text-text-muted text-right text-xs tabular-nums" aria-live="off">
							{length} / {APPEAL_MAX_CHARS}
						</p>
						<div>
							<SuiButton
								type="submit"
								size="lg"
								class="min-h-11"
								loading={form.isSubmitting}
							>
								{t('account.appeal.form.submit')}
							</SuiButton>
						</div>
					</SuiForm>
				</div>
			{:else if !existing || existing.status !== 'open'}
				<Alert class="mt-4" data-testid="appeal-closed">
					<AlertDescription>
						{#if !view.appealSeason}
							{view.season?.status === 'final'
								? t('account.appeal.closed.final')
								: t('account.appeal.closed.notYet')}
						{:else if view.appealDeadline !== null && view.serverNow >= view.appealDeadline}
							{t('account.appeal.closed.window')}
						{:else if !view.appealParticipant}
							{t('account.appeal.closed.notParticipant')}
						{:else}
							{t('account.appeal.closed.notEntitled')}
						{/if}
					</AlertDescription>
				</Alert>
			{/if}
		{/if}
	</StateBlock>
</div>
