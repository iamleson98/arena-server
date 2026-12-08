<script lang="ts">
	import { accountFormEnhance } from '#lib/admin/adminEnhance.js';
	import { adminErrorMessage } from '#lib/admin/messages.js';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { translate, type TranslationKey } from '#lib/i18n/index.js';
	import { stepUpCodeSchema } from '#lib/schemas/admin-stepup.js';
	import { SuiButton, SuiForm, SuiInput, createSuiForm, suiEnhance } from '#lib/sui/index.js';
	import type { ActionData, PageData } from './$types';

	let { data, form: result }: { data: PageData; form: ActionData } = $props();

	const t = (key: TranslationKey, params?: Record<string, string | number>) =>
		translate(data.lang, key, params);

	// the browser checks the shape live; the server decides
	const form = createSuiForm(stepUpCodeSchema(t('admin.stepUp.codeFormat')));

	const message = $derived(result ? adminErrorMessage(data.lang, result) : null);
	const otherLang = $derived(data.lang === 'vi' ? 'en' : 'vi');
</script>

<svelte:head>
	<title>{t('admin.stepUp.title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[32rem] px-(--gutter) py-12">
	<div
		class="bg-surface border-border rounded-(--radius-card) border p-8"
		style="box-shadow: var(--shadow-card)"
	>
		<h1 class="text-text" lang={data.lang}>{t('admin.stepUp.title')}</h1>
		<p class="text-text-muted mt-2" lang={data.lang}>{t('admin.stepUp.intro')}</p>

		{#if message}
			<Alert variant="destructive" class="mt-6">
				<AlertDescription>{message}</AlertDescription>
			</Alert>
		{/if}

		<SuiForm
			{form}
			method="POST"
			showFormErrors
			class="mt-6 grid gap-4"
			{@attach suiEnhance(form, accountFormEnhance)}
		>
			<input type="hidden" name="returnTo" value={data.returnTo} />
			<SuiInput
				field={form.fields.code}
				label={t('admin.stepUp.code')}
				subText={t('admin.stepUp.codeHint')}
				inputmode="numeric"
				autocomplete="one-time-code"
				maxlength={7}
				required
			/>
			<div>
				<SuiButton type="submit" loading={form.isSubmitting}>
					{t('admin.stepUp.submit')}
				</SuiButton>
			</div>
		</SuiForm>

		<p class="mt-6 text-sm">
			<a
				class="text-text-muted underline"
				href={`?${new URLSearchParams({ returnTo: data.returnTo, lang: otherLang })}`}
				data-sveltekit-reload
				hreflang={otherLang}>{translate(otherLang, 'lang.switchTo')}</a
			>
		</p>
	</div>
</section>
