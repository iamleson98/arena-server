<script lang="ts">
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiTextarea } from '#lib/sui/input/index.js';
	import AdminActionForm from './AdminActionForm.svelte';

	/**
	 * A destructive or hard-to-undo admin action behind a confirm dialog. `reasonLabel` adds a reason
	 * field (required unless `reasonOptional`) that travels with the post as `reason` and is written
	 * to the audit log by the action.
	 */
	let {
		action,
		triggerLabel,
		title,
		description,
		confirmLabel,
		fields = {},
		reasonLabel,
		reasonOptional = false,
		destructive = true,
		testid
	}: {
		/** The action name (`?/name`). */
		action: string;
		triggerLabel: string;
		title: string;
		description: string;
		confirmLabel: string;
		fields?: Record<string, string>;
		reasonLabel?: string;
		reasonOptional?: boolean;
		destructive?: boolean;
		testid?: string;
	} = $props();

	const { t, locale } = useI18n();
	let open = $state(false);
	let reason = $state('');
</script>

<SuiButton
	variant="outline"
	size="sm"
	color={destructive ? 'error' : undefined}
	onclick={() => (open = true)}
	data-testid={testid}
>
	{triggerLabel}
</SuiButton>

<AlertDialog.Root bind:open>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>{title}</AlertDialog.Title>
			<AlertDialog.Description>{description}</AlertDialog.Description>
		</AlertDialog.Header>
		<AdminActionForm
			action={actionUrl(action, locale)}
			onsuccess={() => {
				open = false;
				reason = '';
			}}
		>
			{#snippet children({ busy })}
				{#each Object.entries(fields) as [name, value] (name)}
					<input type="hidden" {name} {value} />
				{/each}
				{#if reasonLabel}
					<SuiTextarea
						name="reason"
						label={reasonLabel}
						bind:value={reason}
						required={!reasonOptional}
						maxlength={500}
						rows={3}
					/>
				{/if}
				<AlertDialog.Footer class="mt-4">
					<AlertDialog.Cancel type="button">{t('admin.ui.cancel')}</AlertDialog.Cancel>
					<SuiButton
						type="submit"
						color={destructive ? 'error' : undefined}
						loading={busy}
						data-testid={testid ? `${testid}-confirm` : undefined}
					>
						{confirmLabel}
					</SuiButton>
				</AlertDialog.Footer>
			{/snippet}
		</AdminActionForm>
	</AlertDialog.Content>
</AlertDialog.Root>
