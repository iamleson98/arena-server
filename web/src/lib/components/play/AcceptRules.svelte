<script lang="ts">
	import { enhance } from '$app/forms';
	import { untrack } from 'svelte';
	import RulesBody from '#lib/components/account/RulesBody.svelte';
	import { formatDateIct } from '#lib/features/account/format.js';
	import type { Block } from '#lib/features/rules/markdown.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { rulesAcceptSchema } from '#lib/schemas/play.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';

	// The rules in force and one accept action; afterwards, the way back to the board.
	let {
		version,
		effectiveAt,
		blocks,
		backHref
	}: { version: string; effectiveAt: number; blocks: Block[]; backHref: string } = $props();

	const { t, locale } = useI18n();
	let accepted = $state(false);

	const form = createSuiForm(rulesAcceptSchema({ accept: t('play.rules.acceptRequired') }), {
		initialValues: untrack(() => ({ acceptRules: false, rulesVersion: version }))
	});

	// a scrolling region has to be reachable by keyboard to be read; set at runtime because the
	// static attribute on a non-interactive role is not valid for the a11y rules
	const focusable = (node: HTMLElement): void => {
		node.tabIndex = 0;
	};
</script>

<p class="text-text-muted text-sm">
	{t('play.rules.version', { version, date: formatDateIct(effectiveAt, locale) })}
</p>

<div
	class="bg-surface-2 border-border max-h-[50vh] overflow-auto rounded-2xl border p-3 text-sm"
	role="region"
	{@attach focusable}
	aria-label={t('play.rules.region')}
	lang={locale}
>
	<RulesBody {blocks} />
</div>

{#if accepted}
	<div class="flex flex-col items-start gap-3" role="status">
		<p class="text-text">{t('play.rules.done', { version })}</p>
		<SuiButton href={backHref} size="lg" class="min-h-11">{t('play.rules.back')}</SuiButton>
	</div>
{:else}
	<SuiForm
		{form}
		method="POST"
		action="?/accept"
		showFormErrors
		formErrorTitle={t('account.form.problem')}
		class="grid gap-3"
		{@attach suiEnhance(form, enhance, {
			invalidateAll: false,
			onsuccess: () => {
				accepted = true;
			}
		})}
	>
		<input type="hidden" name="rulesVersion" value={version} />
		<SuiCheckbox field={form.fields.acceptRules} label={t('play.rules.accept', { version })} />
		<SuiButton type="submit" size="lg" fullWidth class="min-h-11" loading={form.isSubmitting}>
			{t('play.rules.submit')}
		</SuiButton>
	</SuiForm>
{/if}
