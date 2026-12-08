<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import { translate, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton, SuiForm, createSuiForm, suiEnhance } from '#lib/sui/index.js';
	import { z } from 'zod';
	import type { ActionData, PageData } from './$types';

	let { data, form: result }: { data: PageData; form: ActionData } = $props();

	const t = (key: TranslationKey, params?: Record<string, string | number>) =>
		translate(data.lang, key, params);

	const form = createSuiForm(z.object({}));
	let checked = $state<number | null>(null);

	const until = (ms: number | null) =>
		ms === null ? '' : new Date(ms).toLocaleTimeString(data.lang === 'vi' ? 'vi-VN' : 'en-US');
	const shown = $derived(
		checked ?? (result && 'checked' in result ? result.verifiedUntil : null)
	);
</script>

<svelte:head>
	<title>{t('admin.check.title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[36rem] px-(--gutter) py-12">
	<h1 class="text-text" lang={data.lang}>{t('admin.check.title')}</h1>
	<p class="text-text-muted mt-2" lang={data.lang}>{t('admin.check.intro')}</p>
	<p class="text-text mt-4" data-testid="check-status">
		{data.verifiedUntil === null || data.verifiedUntil <= Date.now()
			? t('admin.check.inactive')
			: t('admin.check.active', { time: until(data.verifiedUntil) })}
	</p>

	<SuiForm
		{form}
		method="POST"
		action="?/check"
		showFormErrors
		class="mt-6 grid gap-4"
		{@attach suiEnhance(form, adminEnhance, {
			onsuccess: onlySuccess((outcome) => {
				checked =
					(outcome.data as { verifiedUntil: number | null } | undefined)?.verifiedUntil ??
					Date.now();
			})
		})}
	>
		<div>
			<SuiButton type="submit" loading={form.isSubmitting}
				>{t('admin.check.submit')}</SuiButton
			>
		</div>
	</SuiForm>

	{#if shown !== null}
		<p class="text-text mt-4" role="status" data-testid="check-done">
			{t('admin.check.done', { time: until(shown) })}
		</p>
	{/if}
</section>
