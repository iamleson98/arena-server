<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { schemaMessages } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { awardFormSchema } from '#lib/schemas/admin-season.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput, SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSelect } from '#lib/sui/select/index.js';

	// An explicit award of a vacated place: who, which place, why, and the current authenticator
	// code. The portal never promotes anyone by itself; the suggestion only pre-selects the player.
	let {
		open = $bindable(false),
		rank,
		userId,
		candidates,
		onsuccess
	}: {
		open?: boolean;
		rank: number;
		userId: string;
		candidates: { userId: string; label: string }[];
		onsuccess: () => void;
	} = $props();
	const { t, locale } = useI18n();

	const form = createSuiForm(awardFormSchema(schemaMessages(t)), {
		initialValues: { userId: '', rank: '1', shared: false, reason: '', stepUpCode: '' }
	});
	$effect(() => {
		if (open) {
			form.fields.userId.value = userId;
			form.fields.rank.value = String(rank) as '1' | '2' | '3';
		}
	});
</script>

<Dialog.Root bind:open onOpenChange={(value) => !value && form.reset()}>
	<Dialog.Content data-testid="award-dialog">
		<Dialog.Header>
			<Dialog.Title>{t('adminseason.review.award.title', { rank })}</Dialog.Title>
			<Dialog.Description>{t('adminseason.review.award.body')}</Dialog.Description>
		</Dialog.Header>
		<SuiForm
			{form}
			method="POST"
			action={actionUrl('award', locale)}
			showFormErrors
			formErrorTitle={t('adminseason.form.problem')}
			class="grid gap-4"
			{@attach suiEnhance(form, adminEnhance, {
				onsuccess: onlySuccess(() => {
					open = false;
					form.reset();
					onsuccess();
				})
			})}
		>
			<SuiSelect
				field={form.fields.userId}
				label={t('adminseason.review.award.player')}
				items={candidates.map((c) => ({ value: c.userId, label: c.label }))}
				required
			/>
			<SuiSelect
				field={form.fields.rank}
				label={t('adminseason.review.award.rank')}
				items={['1', '2', '3'].map((value) => ({ value, label: value }))}
				required
			/>
			<SuiCheckbox
				field={form.fields.shared}
				label={t('adminseason.review.award.shared')}
				subText={t('adminseason.review.award.shared.hint')}
			/>
			<SuiTextarea
				field={form.fields.reason}
				label={t('adminseason.field.reason')}
				subText={t('adminseason.field.reason.hint')}
				rows={3}
				maxlength={500}
				required
			/>
			<SuiInput
				field={form.fields.stepUpCode}
				label={t('adminseason.field.code')}
				subText={t('adminseason.field.code.hint')}
				inputmode="numeric"
				autocomplete="one-time-code"
				maxlength={7}
				required
			/>
			<Dialog.Footer class="gap-2">
				<SuiButton type="button" variant="outline" onclick={() => (open = false)}>
					{t('adminseason.cancel')}
				</SuiButton>
				<SuiButton type="submit" loading={form.isSubmitting} data-testid="award-confirm">
					{t('adminseason.review.award')}
				</SuiButton>
			</Dialog.Footer>
		</SuiForm>
	</Dialog.Content>
</Dialog.Root>
