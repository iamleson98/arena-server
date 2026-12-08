<script lang="ts">
	import { accountFormEnhance } from '#lib/admin/adminEnhance.js';
	import { adminErrorMessage } from '#lib/admin/messages.js';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { VERIFY_PATH } from '#lib/admin-paths.js';
	import { translate, type TranslationKey } from '#lib/i18n/index.js';
	import { enrolCodeSchema, stepUpCodeSchema } from '#lib/schemas/admin-stepup.js';
	import { SuiButton, SuiForm, SuiInput, createSuiForm, suiEnhance } from '#lib/sui/index.js';
	import type { ActionData, PageData } from './$types';

	let { data, form: result }: { data: PageData; form: ActionData } = $props();

	const t = (key: TranslationKey, params?: Record<string, string | number>) =>
		translate(data.lang, key, params);

	// the browser checks the shape live; the server decides
	const codeForm = createSuiForm(enrolCodeSchema(t('admin.enrol.cliCodeFormat')));
	const firstForm = createSuiForm(stepUpCodeSchema(t('admin.stepUp.codeFormat')));

	// the secret exists only in this action's answer (never in the URL or storage)
	const started = $derived(result && 'started' in result ? result.started : null);

	const message = $derived(result?.code ? adminErrorMessage(data.lang, result) : null);
	const otherLang = $derived(data.lang === 'vi' ? 'en' : 'vi');
</script>

<svelte:head>
	<title>{t('admin.enrol.title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[36rem] px-(--gutter) py-12">
	<div
		class="bg-surface border-border rounded-(--radius-card) border p-8"
		style="box-shadow: var(--shadow-card)"
	>
		<h1 class="text-text" lang={data.lang}>{t('admin.enrol.title')}</h1>

		{#if message}
			<Alert variant="destructive" class="mt-6">
				<AlertDescription>{message}</AlertDescription>
			</Alert>
		{/if}

		{#if data.enrolled}
			<p class="text-text-muted mt-2" lang={data.lang}>{t('admin.enrol.already')}</p>
			<div class="mt-6">
				<SuiButton
					href={`${VERIFY_PATH}?${new URLSearchParams({ returnTo: data.returnTo, lang: data.lang })}`}
					data-sveltekit-reload>{t('admin.enrol.toVerify')}</SuiButton
				>
			</div>
		{:else if started}
			<h2 class="text-text mt-6" lang={data.lang}>{t('admin.enrol.secretTitle')}</h2>
			<p class="text-text-muted mt-2" lang={data.lang}>{t('admin.enrol.secretIntro')}</p>
			<dl class="mt-4 grid gap-3">
				<div>
					<dt class="text-text-muted text-sm">{t('admin.enrol.secret')}</dt>
					<dd class="text-text font-mono break-all select-all" data-testid="enrol-secret">
						{started.secretBase32}
					</dd>
				</div>
				<div>
					<dt class="text-text-muted text-sm">{t('admin.enrol.uri')}</dt>
					<dd class="text-text font-mono text-sm break-all select-all">
						{started.otpauthUri}
					</dd>
				</div>
			</dl>
			<div class="mt-4">
				<SuiButton href={started.otpauthUri} variant="outline"
					>{t('admin.enrol.openApp')}</SuiButton
				>
			</div>

			<SuiForm
				form={firstForm}
				method="POST"
				action="?/complete"
				showFormErrors
				class="mt-6 grid gap-4"
				{@attach suiEnhance(firstForm, accountFormEnhance)}
			>
				<input type="hidden" name="pending" value={started.pending} />
				<input type="hidden" name="returnTo" value={data.returnTo} />
				<SuiInput
					field={firstForm.fields.code}
					label={t('admin.enrol.firstCode')}
					subText={t('admin.enrol.firstCodeHint')}
					inputmode="numeric"
					autocomplete="one-time-code"
					maxlength={7}
					required
				/>
				<div>
					<SuiButton type="submit" loading={firstForm.isSubmitting}>
						{t('admin.enrol.complete')}
					</SuiButton>
				</div>
			</SuiForm>
		{:else}
			<p class="text-text-muted mt-2" lang={data.lang}>{t('admin.enrol.intro')}</p>
			<SuiForm
				form={codeForm}
				method="POST"
				action="?/begin"
				showFormErrors
				class="mt-6 grid gap-4"
				{@attach suiEnhance(codeForm, accountFormEnhance)}
			>
				<SuiInput
					field={codeForm.fields.code}
					label={t('admin.enrol.cliCode')}
					subText={t('admin.enrol.cliCodeHint')}
					autocomplete="off"
					autocapitalize="characters"
					spellcheck={false}
					maxlength={45}
					required
				/>
				<div>
					<SuiButton type="submit" loading={codeForm.isSubmitting}>
						{t('admin.enrol.begin')}
					</SuiButton>
				</div>
			</SuiForm>
		{/if}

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
