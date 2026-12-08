<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import Panel from '#lib/components/admin/Panel.svelte';
	import { actionUrl, ictLocalToUtcMs } from '#lib/features/admin/format.js';
	import { REGISTRATION_KEYS, schemaMessages } from '#lib/features/admin/seasons/common.js';
	import {
		ALWAYS_EDITABLE,
		SECTIONS,
		WEEKDAY_FIELDS,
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
	import { SuiInput, SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSelect } from '#lib/sui/select/index.js';
	import AdminTime from './AdminTime.svelte';

	// One form for creating a season and for editing it. Everything is plain fields (days, hours,
	// minutes, ICT times); the server maps them onto the stored config and the season module's own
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

	const weekday = (day: number): string =>
		new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
			weekday: 'long',
			timeZone: 'UTC'
		}).format(Date.UTC(2024, 0, 7 + day));

	function items(field: FieldSpec) {
		if (field.name === 'rulesVersion') {
			return [
				{ value: '', label: t('adminseason.f.rulesVersion.current') },
				...rulesVersions.map((version) => ({ value: version, label: version }))
			];
		}
		if (field.name === 'registration') {
			return (field.options ?? []).map((option) => ({
				value: option,
				label: t(REGISTRATION_KEYS[option as keyof typeof REGISTRATION_KEYS]),
				disabled: locked && !registrationAllowed(scheduledRegistration, option)
			}));
		}
		return (field.options ?? []).map((option) => ({
			value: option,
			label: weekday(Number(option))
		}));
	}

	const moment = (name: 'startsAt' | 'endsAt' | 'swissStartsAt'): number | null => {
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
		{@const on = section.switch ? flag(section.switch).value === true : true}
		<Panel
			title={t(`adminseason.sec.${section.id}` as TranslationKey)}
			testid={`section-${section.id}`}
		>
			<p class="text-text-muted mb-4 max-w-[70ch] text-sm">
				{t(`adminseason.sec.${section.id}.desc` as TranslationKey)}
			</p>
			{#if section.switch}
				<div class="mb-4">
					<SuiCheckbox
						field={flag(section.switch)}
						label={label(section.switch)}
						subText={hint(section.switch)}
						disabled={!editable(section.switch)}
					/>
				</div>
			{/if}
			{#if on}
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
						{:else if field.kind === 'textarea'}
							<div class="md:col-span-2">
								<SuiTextarea
									field={text(field.name) as never}
									label={label(field.name)}
									subText={hint(field.name)}
									rows={5}
									disabled={!editable(field.name)}
								/>
							</div>
						{:else}
							<div>
								<SuiInput
									field={text(field.name)}
									label={label(field.name)}
									subText={hint(field.name)}
									type={field.kind === 'datetime'
										? 'datetime-local'
										: field.kind === 'time'
											? 'time'
											: field.kind}
									step={field.step}
									disabled={!editable(field.name)}
									required={field.name !== 'swissStartsAt'}
								/>
								{#if field.name === 'startsAt' || field.name === 'endsAt' || field.name === 'swissStartsAt'}
									{@const at = moment(field.name)}
									{#if at !== null}
										<p class="text-text-muted mt-1 text-xs">
											<AdminTime {at} />
										</p>
									{/if}
								{/if}
							</div>
						{/if}
						{#if section.id === 'arena' && field.name === 'arenaName'}
							<fieldset class="md:col-span-2">
								<legend class="text-text mb-1 text-sm font-medium"
									>{label('arenaDays')}</legend
								>
								<div class="flex flex-wrap gap-x-5 gap-y-1">
									{#each WEEKDAY_FIELDS as day, index (day)}
										<SuiCheckbox
											field={flag(day)}
											label={weekday(index)}
											disabled={!editable(day)}
										/>
									{/each}
								</div>
								<p class="text-text-muted mt-1 text-xs">{hint('arenaDays')}</p>
							</fieldset>
						{/if}
					{/each}
				</div>
			{/if}
		</Panel>
	{/each}

	<div class="flex flex-wrap items-center gap-3">
		<SuiButton type="submit" size="lg" loading={form.isSubmitting} data-testid="season-save">
			{mode === 'create' ? t('adminseason.create') : t('adminseason.save')}
		</SuiButton>
		<p class="text-success text-sm" role="status" data-testid="season-saved">{saved ?? ''}</p>
	</div>
</SuiForm>
