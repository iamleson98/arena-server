<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';
	import { GUARDIAN_NAME_MAX_CHARS } from '#lib/schemas/auth.js';
	import { ADULT_AGE, MIN_AGE, ageOn } from '#lib/schemas/profile.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import type { SuiFieldHandle } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';

	// What a sign-up records besides the sign-in: the public display name, the date of birth
	// (16+; under 18 the name and email of a parent or guardian, who confirms by email) and the
	// acceptance of the rules. The guardian fields show once the date of birth says under 18
	// (the server checks the age again on its own clock).
	let {
		displayName,
		birthDate,
		guardianName,
		guardianEmail,
		acceptRules
	}: {
		displayName: SuiFieldHandle<string>;
		birthDate: SuiFieldHandle<string>;
		guardianName: SuiFieldHandle<string | undefined>;
		guardianEmail: SuiFieldHandle<string | undefined>;
		acceptRules: SuiFieldHandle<boolean>;
	} = $props();

	const { t, localized } = useI18n();
	const minor = $derived.by(() => {
		const age = ageOn(birthDate.value, Date.now());
		return age !== null && age >= MIN_AGE && age < ADULT_AGE;
	});
</script>

<SuiInput
	field={displayName}
	label={t('auth.f.displayName')}
	subText={t('auth.f.displayNameHint')}
	autocomplete="nickname"
	maxlength={40}
	required
/>
<SuiInput
	field={birthDate}
	type="date"
	label={t('auth.f.birthDate')}
	subText={t('auth.f.birthDateHint')}
	autocomplete="bday"
	required
/>
{#if minor}
	<fieldset
		class="border-border grid gap-3 rounded-(--radius-card) border p-4"
		data-testid="guardian-fields"
	>
		<legend class="text-text px-1 text-sm font-semibold">{t('auth.f.guardianTitle')}</legend>
		<p class="text-text-muted text-sm">{t('auth.f.guardianIntro')}</p>
		<SuiInput
			field={guardianName}
			label={t('auth.f.guardianName')}
			autocomplete="off"
			maxlength={GUARDIAN_NAME_MAX_CHARS}
			required
		/>
		<SuiInput
			field={guardianEmail}
			type="email"
			label={t('auth.f.guardianEmail')}
			autocomplete="off"
			required
		/>
	</fieldset>
{/if}
<SuiCheckbox field={acceptRules} label={t('auth.f.rules')} required />
<a class="text-sm underline" href={localized('/rules')} target="_blank" rel="noopener">
	{t('auth.f.rulesLink')}
</a>
