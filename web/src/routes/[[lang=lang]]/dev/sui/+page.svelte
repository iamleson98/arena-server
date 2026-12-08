<script lang="ts">
	import { z } from 'zod';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();

	const schema = z.object({ name: z.string().min(2) });
	let greeted = $state('');

	const form = createSuiForm(schema, {
		onsubmit: (data) => {
			greeted = data.name;
		}
	});
</script>

<section class="mx-auto max-w-[70rem] px-(--gutter) py-8">
	<h1>sui</h1>
	<SuiForm {form} class="mt-6 grid max-w-sm gap-4">
		<SuiInput field={form.fields.name} label={t('dev.sui.name')} required />
		<SuiButton type="submit">{t('dev.sui.submit')}</SuiButton>
	</SuiForm>
	{#if greeted}<p class="mt-4" role="status">{t('dev.sui.greeting', { name: greeted })}</p>{/if}
</section>
