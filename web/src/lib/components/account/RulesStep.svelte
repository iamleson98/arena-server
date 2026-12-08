<script lang="ts">
	import { enhance } from '$app/forms';
	import { untrack } from 'svelte';
	import { formatDateIct } from '#lib/features/account/format.js';
	import type { Block } from '#lib/features/rules/markdown.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { joinSchema } from '#lib/schemas/account.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import RulesBody from './RulesBody.svelte';

	// Step 3: read the Official Rules (the box unlocks at the bottom), accept, and join or
	// re-accept. One form; the server records the version that was shown.
	let {
		version,
		effectiveAt,
		blocks,
		mode,
		inviteRequired,
		initialInvite,
		onsuccess
	}: {
		version: string;
		effectiveAt: number;
		blocks: Block[];
		mode: 'join' | 'accept';
		inviteRequired: boolean;
		initialInvite: string;
		onsuccess: () => void | Promise<void>;
	} = $props();

	const { t, locale, localized } = useI18n();

	const form = createSuiForm(
		joinSchema({
			accept: t('account.join.rules.acceptRequired'),
			invite: t('account.join.invite.format')
		}),
		{
			initialValues: untrack(() => ({
				acceptRules: false,
				rulesVersion: version,
				inviteCode: initialInvite
			}))
		}
	);
	$effect(() => {
		form.fields.rulesVersion.value = version;
	});

	// a scrolling region has to be reachable by keyboard to be read; set at runtime because the
	// static attribute on a non-interactive role is not valid for the a11y rules
	const focusable = (node: HTMLElement): void => {
		node.tabIndex = 0;
	};

	let region = $state<HTMLElement | null>(null);
	let read = $state(false);
	const check = (): void => {
		if (read || !region) return;
		if (region.scrollTop + region.clientHeight >= region.scrollHeight - 4) read = true;
	};
	$effect(() => {
		void blocks;
		// text that fits without scrolling counts as read
		queueMicrotask(check);
	});
</script>

<h3 class="text-text text-lg font-bold">{t('account.join.rules.title')}</h3>
<p class="text-text-muted mt-1 text-sm">
	{t('account.join.rules.version', { version, date: formatDateIct(effectiveAt, locale) })}
	<a class="text-text underline" href={localized('/rules')} target="_blank" rel="noopener">
		{t('account.join.rules.open')}
	</a>
</p>

<div
	bind:this={region}
	onscroll={check}
	class="bg-surface-2 border-border mt-3 max-h-48 overflow-auto rounded-2xl border p-3 text-sm sm:max-h-64"
	role="region"
	{@attach focusable}
	aria-label={t('account.join.rules.region')}
	lang={locale}
>
	<RulesBody {blocks} />
</div>
<p class="text-text-muted mt-2 text-[13px]" aria-live="polite">
	{read ? t('account.join.rules.read') : t('account.join.rules.scroll')}
</p>

<SuiForm
	{form}
	method="POST"
	action={mode === 'join' ? '?/join' : '?/accept'}
	showFormErrors
	formErrorTitle={t('account.form.problem')}
	class="mt-3 grid gap-3"
	{@attach suiEnhance(form, enhance, { invalidateAll: false, onsuccess })}
>
	<input type="hidden" name="rulesVersion" value={version} />
	{#if mode === 'join' && inviteRequired}
		<SuiInput
			field={form.fields.inviteCode}
			label={t('account.join.invite.label')}
			subText={t('account.join.invite.hint')}
			autocomplete="off"
			autocapitalize="off"
			spellcheck={false}
			maxlength={128}
		/>
	{:else if mode === 'join'}
		<input type="hidden" name="inviteCode" value={initialInvite} />
	{/if}
	<SuiCheckbox
		field={form.fields.acceptRules}
		label={t('account.join.rules.accept', { version })}
		disabled={!read}
	/>
	<SuiButton
		type="submit"
		size="lg"
		fullWidth
		class="min-h-11"
		loading={form.isSubmitting}
		disabled={!read}
	>
		{mode === 'join' ? t('account.join.rules.submit') : t('account.me.reaccept.submit')}
	</SuiButton>
</SuiForm>
