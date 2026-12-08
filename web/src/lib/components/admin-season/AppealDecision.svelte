<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { schemaMessages } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { decideAppealSchema } from '#lib/schemas/admin-season.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSelect } from '#lib/sui/select/index.js';

	// The decision on one open appeal: accept or reject, with a written reply the appellant sees.
	// Accepting does not change anything else by itself: the proposed follow-up is confirmed on its own.
	let {
		appealId,
		ondecided
	}: { appealId: string; ondecided: (followUp: string | null) => void } = $props();
	const { t, locale } = useI18n();

	const form = createSuiForm(decideAppealSchema(schemaMessages(t)), {
		initialValues: { decision: 'reject', reply: '' }
	});
</script>

<SuiForm
	{form}
	method="POST"
	action={actionUrl('decide', locale)}
	showFormErrors
	formErrorTitle={t('adminseason.form.problem')}
	class="mt-4 grid gap-3"
	{@attach suiEnhance(form, adminEnhance, {
		onsuccess: onlySuccess((result) => {
			ondecided((result.data as { followUp: string | null }).followUp);
			form.reset();
		})
	})}
>
	<input type="hidden" name="appealId" value={appealId} />
	<SuiSelect
		field={form.fields.decision}
		label={t('adminseason.appeals.decision')}
		items={[
			{ value: 'accept', label: t('adminseason.appeals.accept') },
			{ value: 'reject', label: t('adminseason.appeals.reject') }
		]}
	/>
	<SuiTextarea
		field={form.fields.reply}
		label={t('adminseason.appeals.reply')}
		subText={t('adminseason.appeals.reply.hint')}
		rows={4}
		maxlength={2000}
		required
	/>
	<div>
		<SuiButton type="submit" loading={form.isSubmitting} data-testid="appeal-decide">
			{t('adminseason.appeals.decide')}
		</SuiButton>
	</div>
</SuiForm>
