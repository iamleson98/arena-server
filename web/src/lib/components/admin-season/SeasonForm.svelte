<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import Panel from '#lib/components/admin/Panel.svelte';
	import { actionUrl, ictLocalToUtcMs } from '#lib/features/admin/format.js';
	import { REGISTRATION_KEYS, schemaMessages } from '#lib/features/admin/seasons/common.js';
	import {
		ALWAYS_EDITABLE,
		SECTIONS,
		registrationAllowed,
		type FieldSpec
	} from '#lib/features/admin/seasons/form.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { seasonFormSchema, type SeasonFormValues } from '#lib/schemas/admin-season.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import {
		SuiForm,
		createSuiForm,
		suiEnhance,
		type SuiFieldHandle
	} from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import { SuiSelect } from '#lib/sui/select/index.js';
	import AdminTime from './AdminTime.svelte';

	// One form for creating a season and for editing it. Everything is plain fields (days, hours,
	// ICT times); the server maps them onto the stored config and the season module's own
	// rules have the last word. Once the season is live only the name and a looser registration
	// mode are editable, the rest is shown as it stands.
	let {
		values,
		mode,
		status = 'scheduled',
		rulesVersions,
		onsaved
	}: {
		values: SeasonFormValues;
		mode: 'create' | 'edit';
		status?: string;
		rulesVersions: string[];
		onsaved?: (data: { changed: boolean; fields: string[] }) => void;
	} = $props();

	const { t, locale } = useI18n();
	// the form starts from the values the page loaded; a save reloads the page, not the form
	// svelte-ignore state_referenced_locally
	const form = createSuiForm(seasonFormSchema(schemaMessages(t)), {
		initialValues: values
	});
	const locked = $derived(mode === 'edit' && status !== 'scheduled');
	const editable = (name: string): boolean => !locked || ALWAYS_EDITABLE.includes(name as never);
	// svelte-ignore state_referenced_locally
	const scheduledRegistration = values.registration;

	const handle = (name: string) =>
		(form.fields as unknown as Record<string, unknown>)[name] as SuiFieldHandle<
			string | number | boolean | null | undefined
		>;
	const text = (name: string) =>
		handle(name) as SuiFieldHandle<string | number | null | undefined>;
	const flag = (name: string) => handle(name) as SuiFieldHandle<boolean | undefined>;
	const pick = (name: string) => handle(name) as SuiFieldHandle<string | undefined>;

	const label = (name: string) => t(`adminseason.f.${name}` as TranslationKey);
	const hint = (name: string) => t(`adminseason.f.${name}.hint` as TranslationKey);

	function items(field: FieldSpec) {
		if (field.name === 'rulesVersion') {
			return [
				{ value: '', label: t('adminseason.f.rulesVersion.current') },
				...rulesVersions.map((version) => ({ value: version, label: version }))
			];
		}
		return (field.options ?? []).map((option) => ({
			value: option,
			label: t(REGISTRATION_KEYS[option as keyof typeof REGISTRATION_KEYS]),
			disabled: locked && !registrationAllowed(scheduledRegistration, option)
		}));
	}

	const moment = (name: 'startsAt' | 'endsAt'): number | null => {
		const value = text(name).value;
		return typeof value === 'string' && value !== '' ? ictLocalToUtcMs(value) : null;
	};

	let saved = $state<string | null>(null);
	const action = $derived(mode === 'create' ? 'create' : 'update');
</script>

<SuiForm
	{form}
	method="POST"
	action={actionUrl(action, locale)}
	showFormErrors
	formErrorTitle={t('adminseason.form.problem')}
	class="grid gap-5"
	{@attach suiEnhance(form, adminEnhance, {
		onsuccess: onlySuccess((result) => {
			const data = result.data as { changed: boolean; fields: string[] };
			saved = data.changed
				? t('adminseason.saved', { count: data.fields.length })
				: t('adminseason.saved.nothing');
			onsaved?.(data);
		})
	})}
>
	{#if locked}
		<p class="text-text-muted bg-surface-2 rounded-2xl p-3 text-sm" data-testid="locked-note">
			{t('adminseason.locked')}
		</p>
	{/if}

	{#each SECTIONS as section (section.id)}
		<Panel
			title={t(`adminseason.sec.${section.id}` as TranslationKey)}
			testid={`section-${section.id}`}
		>
			<p class="text-text-muted mb-4 max-w-[70ch] text-sm">
				{t(`adminseason.sec.${section.id}.desc` as TranslationKey)}
			</p>
			<div class="grid gap-4 md:grid-cols-2">
				{#each section.fields as field (field.name)}
					{#if field.kind === 'bool'}
						<div class="md:col-span-2">
							<SuiCheckbox
								field={flag(field.name)}
								label={label(field.name)}
								subText={hint(field.name)}
								disabled={!editable(field.name)}
							/>
						</div>
					{:else if field.kind === 'select'}
						<SuiSelect
							field={pick(field.name)}
							label={label(field.name)}
							subText={hint(field.name)}
							items={items(field)}
							disabled={!editable(field.name)}
						/>
					{:else}
						<div>
							<SuiInput
								field={text(field.name)}
								label={label(field.name)}
								subText={hint(field.name)}
								type={field.kind === 'datetime' ? 'datetime-local' : field.kind}
								step={field.step}
								disabled={!editable(field.name)}
								required
							/>
							{#if field.name === 'startsAt' || field.name === 'endsAt'}
								{@const at = moment(field.name)}
								{#if at !== null}
									<p class="text-text-muted mt-1 text-xs">
										<AdminTime {at} />
									</p>
								{/if}
							{/if}
						</div>
					{/if}
				{/each}
			</div>
		</Panel>
	{/each}

	<div class="flex flex-wrap items-center gap-3">
		<SuiButton type="submit" size="lg" loading={form.isSubmitting} data-testid="season-save">
			{mode === 'create' ? t('adminseason.create') : t('adminseason.save')}
		</SuiButton>
		<p class="text-success text-sm" role="status" data-testid="season-saved">{saved ?? ''}</p>
	</div>
</SuiForm>
