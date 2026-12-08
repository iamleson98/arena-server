<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import { actionUrl } from '#lib/features/admin/format.js';
	import {
		INVITE_STATE_KEYS,
		schemaMessages,
		statusLabel
	} from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { inviteFormSchema } from '#lib/schemas/admin-season.js';
	import type { InviteListing } from '#lib/server/seasons/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import { suiColumn, renderSnippet } from '#lib/sui/data-table/index.js';
	import ActionDialog from './ActionDialog.svelte';
	import AdminTime from './AdminTime.svelte';
	import DataList from './DataList.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';

	// Invitations of a season. The code of a new one is shown once, in this panel, as the full
	// join link; only its hash is stored, so it cannot be shown again.
	let { invites, final }: { invites: InviteListing[]; final: boolean } = $props();
	const { t, locale } = useI18n();

	const form = createSuiForm(inviteFormSchema(schemaMessages(t)), {
		initialValues: { maxUses: undefined, expiresAt: '' }
	});
	let created = $state<string | null>(null);
	let copied = $state(false);
	const link = $derived(created === null ? '' : `${page.url.origin}/join/${created}`);

	async function copy() {
		try {
			await navigator.clipboard.writeText(link);
			copied = true;
		} catch {
			copied = false;
		}
	}

	const STATE_TONE = {
		active: 'ok',
		revoked: 'muted',
		expired: 'muted',
		exhausted: 'warn'
	} as const;
	const col = suiColumn<InviteListing>();
	const columns = [
		col.display({
			id: 'created',
			header: t('adminseason.invites.col.created'),
			cell: ({ row }) => renderSnippet(createdCell, row.original)
		}),
		col.display({
			id: 'uses',
			header: t('adminseason.invites.col.uses'),
			cell: ({ row }) => usesText(row.original)
		}),
		col.display({
			id: 'expires',
			header: t('adminseason.invites.col.expires'),
			cell: ({ row }) => renderSnippet(expiryCell, row.original)
		}),
		col.display({
			id: 'state',
			header: t('adminseason.invites.col.state'),
			cell: ({ row }) => renderSnippet(stateCell, row.original)
		}),
		col.display({
			id: 'actions',
			header: '',
			cell: ({ row }) => renderSnippet(actionCell, row.original)
		})
	];
	const usesText = (invite: InviteListing) =>
		invite.maxUses === null
			? t('adminseason.invites.uses.unlimited', { uses: invite.uses })
			: t('adminseason.invites.uses.of', { uses: invite.uses, max: invite.maxUses });
</script>

{#snippet createdCell(invite: InviteListing)}<AdminTime at={invite.createdAt} />{/snippet}
{#snippet expiryCell(invite: InviteListing)}
	{#if invite.expiresAt === null}{t('adminseason.invites.never')}{:else}<AdminTime
			at={invite.expiresAt}
		/>{/if}
{/snippet}
{#snippet stateCell(invite: InviteListing)}
	<StatusPill tone={STATE_TONE[invite.state]}
		>{statusLabel(t, INVITE_STATE_KEYS, invite.state)}</StatusPill
	>
{/snippet}
{#snippet actionCell(invite: InviteListing)}
	{#if invite.state === 'active'}
		<ActionDialog
			action="revoke"
			title={t('adminseason.invites.revoke.title')}
			description={t('adminseason.invites.revoke.body')}
			confirmLabel={t('adminseason.invites.revoke')}
			triggerLabel={t('adminseason.invites.revoke')}
			hidden={{ inviteId: invite.id }}
			testid="revoke-invite"
		/>
	{/if}
{/snippet}

<Panel title={t('adminseason.invites.title')} testid="invites">
	<p class="text-text-muted mb-4 max-w-[70ch] text-sm">{t('adminseason.invites.intro')}</p>

	{#if created !== null}
		<div
			class="border-warn/50 bg-surface-2 mb-5 grid gap-3 rounded-2xl border p-4"
			role="status"
			data-testid="invite-created"
		>
			<p class="text-text text-sm font-semibold">{t('adminseason.invites.once')}</p>
			<div class="flex flex-wrap items-center gap-2">
				<input
					class="border-border bg-surface text-text min-h-11 min-w-0 flex-1 rounded-xl border px-3 font-mono text-sm"
					readonly
					value={link}
					aria-label={t('adminseason.invites.link')}
					data-testid="invite-link"
					onfocus={(event) => event.currentTarget.select()}
				/>
				<SuiButton variant="outline" onclick={copy} data-testid="invite-copy">
					{copied ? t('adminseason.invites.copied') : t('adminseason.invites.copy')}
				</SuiButton>
			</div>
			<div>
				<SuiButton
					variant="ghost"
					size="sm"
					onclick={() => {
						created = null;
						copied = false;
					}}
				>
					{t('adminseason.invites.dismiss')}
				</SuiButton>
			</div>
		</div>
	{/if}

	{#if !final}
		<SuiForm
			{form}
			method="POST"
			action={actionUrl('invite', locale)}
			showFormErrors
			formErrorTitle={t('adminseason.form.problem')}
			class="mb-5 grid items-start gap-3 sm:grid-cols-[1fr_1fr_auto]"
			{@attach suiEnhance(form, adminEnhance, {
				onsuccess: onlySuccess(async (result) => {
					created = (result.data as { code: string }).code;
					copied = false;
					form.reset();
					await invalidateAll();
				})
			})}
		>
			<SuiInput
				field={form.fields.maxUses}
				type="number"
				min={1}
				label={t('adminseason.invites.maxUses')}
				subText={t('adminseason.invites.maxUses.hint')}
			/>
			<SuiInput
				field={form.fields.expiresAt}
				type="datetime-local"
				label={t('adminseason.invites.expiresAt')}
				subText={t('adminseason.invites.expiresAt.hint')}
			/>
			<div class="sm:pt-6">
				<SuiButton type="submit" loading={form.isSubmitting} data-testid="invite-create">
					{t('adminseason.invites.create')}
				</SuiButton>
			</div>
		</SuiForm>
	{/if}

	{#if invites.length === 0}
		<EmptyNote text={t('adminseason.invites.empty')} />
	{:else}
		<DataList
			rows={invites}
			{columns}
			rowId={(invite) => invite.id}
			emptyText={t('adminseason.invites.empty')}
			label={t('adminseason.invites.title')}
		>
			{#snippet card(invite)}
				<div class="grid gap-2 text-sm">
					<div class="flex items-center justify-between gap-2">
						<StatusPill tone={STATE_TONE[invite.state]}>
							{statusLabel(t, INVITE_STATE_KEYS, invite.state)}
						</StatusPill>
						<span class="text-text-muted tabular-nums">{usesText(invite)}</span>
					</div>
					<p>
						<span class="text-text-muted">{t('adminseason.invites.col.created')}:</span>
						<AdminTime at={invite.createdAt} />
					</p>
					<p>
						<span class="text-text-muted">{t('adminseason.invites.col.expires')}:</span>
						{#if invite.expiresAt === null}{t(
								'adminseason.invites.never'
							)}{:else}<AdminTime at={invite.expiresAt} />{/if}
					</p>
					{@render actionCell(invite)}
				</div>
			{/snippet}
		</DataList>
	{/if}
</Panel>
