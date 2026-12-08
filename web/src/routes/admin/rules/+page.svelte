<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import RulesBody from '#lib/components/account/RulesBody.svelte';
	import { actionUrl, formatIct } from '#lib/features/admin/format.js';
	import { parseRules } from '#lib/features/rules/markdown.js';
	import { useI18n } from '#lib/i18n/index.js';
	import {
		CHANGELOG_MAX,
		publishRulesSchema,
		type RulesFormValues
	} from '#lib/schemas/admin-rules.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiDateTimePicker } from '#lib/sui/date/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSwitch } from '#lib/sui/switch/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const { t, locale } = useI18n();

	// the newest version's text seeds the editor once; the form owns its values from there
	const seed = (): RulesFormValues => ({
		textVi: data.draft.textVi,
		textEn: data.draft.textEn,
		changelog: '',
		effectiveAt: '',
		material: false
	});

	const form = createSuiForm(
		publishRulesSchema({
			text: t('admin.rules.err.text'),
			changelog: t('admin.rules.err.changelog'),
			changelogRequired: t('admin.rules.err.changelog_required'),
			effectiveAt: t('admin.rules.err.effectiveAt')
		}),
		{ initialValues: seed() }
	);

	let previewLang = $state<'vi' | 'en'>(locale);
	let published = $state<string | null>(null);

	const previewText = $derived(
		previewLang === 'vi' ? (form.fields.textVi.value ?? '') : (form.fields.textEn.value ?? '')
	);
	const blocks = $derived(parseRules(previewText));
	const material = $derived(form.fields.material.value === true);
</script>

<svelte:head><title>{t('admin.nav.rules')} - {t('admin.shell.title')}</title></svelte:head>

<PageHeader title={t('admin.nav.rules')} description={t('admin.rules.intro')} />

<div class="grid grid-cols-[minmax(0,1fr)] gap-4">
	<Panel title={t('admin.rules.versions.title')} testid="rules-versions">
		{#if data.versions.length === 0}
			<EmptyNote text={t('admin.rules.versions.empty')} />
		{:else}
			<ul class="divide-border divide-y text-sm">
				{#each data.versions as v (v.version)}
					<li class="grid gap-1 py-2.5" data-testid="rules-version">
						<div class="flex flex-wrap items-center gap-2">
							<b class="text-text">{v.version}</b>
							{#if v.version === data.inForce}
								<StatusPill tone="ok">{t('admin.rules.inForce')}</StatusPill>
							{:else if v.effectiveAt > data.serverNow}
								<StatusPill tone="warn">{t('admin.rules.scheduled')}</StatusPill>
							{:else}
								<StatusPill tone="muted">{t('admin.rules.superseded')}</StatusPill>
							{/if}
							{#if v.material}<StatusPill tone="warn"
									>{t('admin.rules.material')}</StatusPill
								>{/if}
							<span class="text-text-muted text-xs"
								>{formatIct(v.effectiveAt, locale)}</span
							>
						</div>
						{#if v.changelog}<p class="text-text-muted whitespace-pre-wrap">
								{v.changelog}
							</p>{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>

	<Panel title={t('admin.rules.publish.title')}>
		<p class="text-text-muted mb-4 text-sm">{t('admin.rules.publish.prospective')}</p>
		{#if published}
			<p
				class="text-success mb-3 text-sm font-semibold"
				role="status"
				data-testid="rules-published"
			>
				{t('admin.rules.publish.done', { version: published })}
			</p>
		{/if}
		<SuiForm
			{form}
			method="POST"
			action={actionUrl('publish', locale)}
			showFormErrors
			formErrorTitle={t('admin.ui.problem')}
			class="grid gap-4"
			{@attach suiEnhance(form, adminEnhance, {
				onsuccess: onlySuccess((result) => {
					published = (result.data as { version?: string } | undefined)?.version ?? null;
					form.fields.changelog.value = '';
					form.fields.material.value = false;
				})
			})}
		>
			<div class="grid gap-4 xl:grid-cols-2">
				<SuiTextarea
					field={form.fields.textVi}
					label={t('admin.rules.f.textVi')}
					rows={14}
					class="font-mono text-xs"
					required
				/>
				<SuiTextarea
					field={form.fields.textEn}
					label={t('admin.rules.f.textEn')}
					rows={14}
					class="font-mono text-xs"
					required
				/>
			</div>
			<SuiTextarea
				field={form.fields.changelog}
				label={t('admin.rules.f.changelog')}
				subText={t('admin.rules.f.changelogHint', { max: CHANGELOG_MAX })}
				rows={3}
			/>
			<div class="grid gap-4 sm:grid-cols-2">
				<SuiDateTimePicker
					field={form.fields.effectiveAt}
					label={t('admin.rules.f.effectiveAt')}
					subText={t('admin.rules.f.effectiveHint')}
					locale={locale === 'vi' ? 'vi-VN' : 'en-US'}
					step={15}
					clearable
				/>
				<SuiSwitch
					field={form.fields.material}
					label={t('admin.rules.f.material')}
					subText={t('admin.rules.f.materialHint')}
				/>
			</div>
			{#if material}
				<p class="text-warn text-sm" role="status">{t('admin.rules.materialWarning')}</p>
			{/if}
			<div>
				<SuiButton type="submit" loading={form.isSubmitting} data-testid="publish-rules">
					{t('admin.rules.publish.button')}
				</SuiButton>
			</div>
		</SuiForm>
	</Panel>

	<Panel title={t('admin.rules.preview.title')} testid="rules-preview">
		<div class="mb-3 flex gap-2" role="group" aria-label={t('admin.rules.preview.lang')}>
			{#each ['vi', 'en'] as const as option (option)}
				<SuiButton
					size="sm"
					variant={previewLang === option ? 'primary' : 'outline'}
					aria-pressed={previewLang === option}
					onclick={() => (previewLang = option)}
				>
					{option === 'vi' ? 'Tiếng Việt' : 'English'}
				</SuiButton>
			{/each}
		</div>
		{#if previewText.trim() === ''}
			<EmptyNote text={t('admin.rules.preview.empty')} />
		{:else}
			<div class="text-text" lang={previewLang}><RulesBody {blocks} /></div>
		{/if}
	</Panel>
</div>
