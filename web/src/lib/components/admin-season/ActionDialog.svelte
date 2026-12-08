<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { schemaMessages } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { confirmSchema, type ConfirmFields } from '#lib/schemas/admin-season.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput, SuiTextarea } from '#lib/sui/input/index.js';

	/**
	 * A confirmation before something that is hard to undo: what will happen, a reason (audited),
	 * and for the irreversible prize actions the CURRENT authenticator code (`stepUpCode`, checked
	 * and spent by the action) and an acknowledgement. The form posts to a `+page.server.ts` action
	 * through `adminEnhance`, so a lapsed step-up opens its dialog and sends the form again.
	 */
	let {
		action,
		title,
		description,
		confirmLabel,
		triggerLabel,
		fields = { reason: true },
		hidden = {},
		destructive = true,
		open = $bindable(false),
		size = 'sm',
		testid,
		onsuccess,
		children
	}: {
		/** The action name (`?/name`). */
		action: string;
		title: string;
		description: string;
		confirmLabel: string;
		/** Shows a button that opens the dialog; leave out when the parent opens it with `open`. */
		triggerLabel?: string;
		fields?: ConfirmFields;
		hidden?: Record<string, string | string[]>;
		destructive?: boolean;
		open?: boolean;
		size?: 'xs' | 'sm' | 'md';
		testid?: string;
		onsuccess?: (data: unknown) => void | Promise<void>;
		/** Extra content above the fields (what is about to change). */
		children?: import('svelte').Snippet;
	} = $props();

	const { t, locale } = useI18n();
	// the fields a dialog asks never change during its life
	// svelte-ignore state_referenced_locally
	const form = createSuiForm(confirmSchema(fields, schemaMessages(t)), {
		initialValues: { reason: '', stepUpCode: '', understood: false }
	});

	const close = () => {
		open = false;
		form.reset();
	};
</script>

{#if triggerLabel}
	<SuiButton
		variant="outline"
		{size}
		color={destructive ? 'error' : undefined}
		onclick={() => (open = true)}
		data-testid={testid}
	>
		{triggerLabel}
	</SuiButton>
{/if}

<Dialog.Root
	bind:open
	onOpenChange={(value) => {
		if (!value) form.reset();
	}}
>
	<Dialog.Content data-testid={testid ? `${testid}-dialog` : undefined}>
		<Dialog.Header>
			<Dialog.Title>{title}</Dialog.Title>
			<Dialog.Description>{description}</Dialog.Description>
		</Dialog.Header>
		<SuiForm
			{form}
			method="POST"
			action={actionUrl(action, locale)}
			showFormErrors
			formErrorTitle={t('adminseason.form.problem')}
			class="grid gap-4"
			{@attach suiEnhance(form, adminEnhance, {
				onsuccess: onlySuccess(async (result) => {
					close();
					await onsuccess?.(result.data);
				})
			})}
		>
			{#each Object.entries(hidden) as [name, value] (name)}
				{#each Array.isArray(value) ? value : [value] as item, index (index)}
					<input type="hidden" {name} value={item} />
				{/each}
			{/each}
			{@render children?.()}
			{#if fields.reason}
				<SuiTextarea
					field={form.fields.reason}
					label={t('adminseason.field.reason')}
					subText={t('adminseason.field.reason.hint')}
					rows={3}
					maxlength={500}
					required
				/>
			{/if}
			{#if fields.understood}
				<SuiCheckbox
					field={form.fields.understood}
					label={t('adminseason.field.understood')}
					required
				/>
			{/if}
			{#if fields.code}
				<SuiInput
					field={form.fields.stepUpCode}
					label={t('adminseason.field.code')}
					subText={t('adminseason.field.code.hint')}
					inputmode="numeric"
					autocomplete="one-time-code"
					maxlength={7}
					required
				/>
			{/if}
			<Dialog.Footer class="gap-2">
				<SuiButton type="button" variant="outline" onclick={close}>
					{t('adminseason.cancel')}
				</SuiButton>
				<SuiButton
					type="submit"
					color={destructive ? 'error' : undefined}
					loading={form.isSubmitting}
					data-testid={testid ? `${testid}-confirm` : undefined}
				>
					{confirmLabel}
				</SuiButton>
			</Dialog.Footer>
		</SuiForm>
	</Dialog.Content>
</Dialog.Root>
