<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import type { SuiFieldHandle } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';

	// What a sign-up records besides the sign-in: the public display name, the date of birth
	// (16+; under 18 with a guardian's consent) and the acceptance of the rules.
	let {
		displayName,
		birthDate,
		guardianConsent,
		acceptRules
	}: {
		displayName: SuiFieldHandle<string>;
		birthDate: SuiFieldHandle<string>;
		guardianConsent: SuiFieldHandle<boolean>;
		acceptRules: SuiFieldHandle<boolean>;
	} = $props();

	const { t, localized } = useI18n();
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
<SuiCheckbox
	field={guardianConsent}
	label={t('auth.f.guardian')}
	subText={t('auth.f.guardianHint')}
/>
<SuiCheckbox field={acceptRules} label={t('auth.f.rules')} required />
<a class="text-sm underline" href={localized('/rules')} target="_blank" rel="noopener">
	{t('auth.f.rulesLink')}
</a>
