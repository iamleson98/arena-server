<script lang="ts">
	import AdminActionForm from '#lib/components/admin/AdminActionForm.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { checklistOf, type ChecklistId } from '#lib/features/admin/review/model.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import type { FinalisePreview } from '#lib/server/standings/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import ActionDialog from './ActionDialog.svelte';
	import AdminTime from './AdminTime.svelte';

	// The finalise guard as a checklist: every precondition is met or says exactly why it is not.
	// FINALISE stays disabled until all pass. It then asks for the fresh authenticator code and an
	// acknowledgement that only an audited revocation can change the result afterwards.
	let { preview, status }: { preview: FinalisePreview; status: string } = $props();
	const { t, locale } = useI18n();

	const rows = $derived(checklistOf(preview.blocks));
	const ready = $derived(rows.every((row) => row.ok));
	let confirming = $state(false);
	let notice = $state('');

	const TITLE: Record<ChecklistId, TranslationKey> = {
		in_review: 'adminseason.review.check.in_review',
		frozen: 'adminseason.review.check.frozen',
		window: 'adminseason.review.check.window',
		settled: 'adminseason.review.check.settled',
		resync: 'adminseason.review.check.resync',
		profiles: 'adminseason.review.check.profiles',
		bracket: 'adminseason.review.check.bracket',
		appeals: 'adminseason.review.check.appeals',
		ties: 'adminseason.review.check.ties'
	};
	const BLOCK: Record<string, TranslationKey> = {
		not_in_review: 'adminseason.review.block.not_in_review',
		not_frozen: 'adminseason.review.block.not_frozen',
		review_window_not_elapsed: 'adminseason.review.block.review_window_not_elapsed',
		review_window_too_short: 'adminseason.review.block.review_window_too_short',
		tournament_not_settled: 'adminseason.review.block.tournament_not_settled',
		final_resync_not_recent: 'adminseason.review.block.final_resync_not_recent',
		top_profiles_not_checked: 'adminseason.review.block.top_profiles_not_checked',
		top_profiles_not_recent: 'adminseason.review.block.top_profiles_not_recent',
		bracket_pending: 'adminseason.review.block.bracket_pending',
		appeals_open: 'adminseason.review.block.appeals_open',
		podium_unresolved: 'adminseason.review.block.podium_unresolved'
	};
	/** The detail that makes a failing row concrete: counts and dates from the preview. */
	function detail(id: ChecklistId): string {
		switch (id) {
			case 'in_review':
				return t('adminseason.review.detail.status', { status });
			case 'resync':
				return t('adminseason.review.detail.resync', {
					stale: preview.staleTournaments,
					total: preview.scoredTournaments
				});
			case 'profiles':
				return t('adminseason.review.detail.profiles', {
					stale: preview.staleProfiles,
					total: preview.topProfiles
				});
			case 'bracket':
				return t('adminseason.review.detail.bracket', { count: preview.bracketPending });
			case 'appeals':
				return t('adminseason.review.detail.appeals', { count: preview.openAppeals });
			case 'ties':
				return t('adminseason.review.detail.ties', { count: preview.podium.ties.length });
			default:
				return '';
		}
	}
</script>

<Panel title={t('adminseason.review.checklist.title')} testid="checklist">
	<p class="text-text-muted mb-4 max-w-[70ch] text-sm">
		{t('adminseason.review.checklist.intro')}
	</p>
	<ul class="grid gap-2">
		{#each rows as row (row.id)}
			<li
				class="border-border flex gap-3 rounded-2xl border p-3"
				data-testid={`check-${row.id}`}
				data-ok={row.ok}
			>
				<span
					class="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold {row.ok
						? 'bg-success/20 text-success'
						: 'bg-danger/20 text-danger'}"
					aria-hidden="true"
				>
					{row.ok ? '✓' : '✕'}
				</span>
				<div class="min-w-0 text-sm">
					<p class="text-text font-medium">
						{t(TITLE[row.id])}
						<span class="sr-only"
							>: {row.ok
								? t('adminseason.review.pass')
								: t('adminseason.review.fail')}</span
						>
					</p>
					{#if !row.ok}
						<ul class="text-danger mt-0.5 grid gap-0.5">
							{#each row.blocks as block (block)}<li>{t(BLOCK[block]!)}</li>{/each}
						</ul>
						<p class="text-text-muted mt-0.5">{detail(row.id)}</p>
						{#if row.id === 'window' && preview.reviewEndsAt !== null}
							<p class="text-text-muted mt-0.5">
								{t('adminseason.review.detail.window')}
								<AdminTime at={preview.reviewEndsAt} />
							</p>
						{/if}
						{#if row.id === 'frozen' && preview.frozenAt === null}
							<p class="text-text-muted mt-0.5">
								{t('adminseason.review.detail.notFrozen')}
							</p>
						{/if}
					{/if}
				</div>
			</li>
		{/each}
	</ul>

	<div class="mt-5 flex flex-wrap items-start gap-3">
		<AdminActionForm
			action={actionUrl('resync', locale)}
			onsuccess={(data) => {
				notice = t('adminseason.review.resync.done', {
					count: (data as { requested: number }).requested
				});
			}}
		>
			{#snippet children({ busy })}
				<SuiButton
					type="submit"
					variant="outline"
					loading={busy}
					data-testid="force-resync"
				>
					{t('adminseason.review.resync')}
				</SuiButton>
			{/snippet}
		</AdminActionForm>
		<SuiButton
			color="error"
			disabled={!ready}
			onclick={() => (confirming = true)}
			data-testid="finalise"
		>
			{t('adminseason.review.finalise')}
		</SuiButton>
	</div>
	<p class="text-text-muted mt-2 text-sm">{t('adminseason.review.resync.hint')}</p>
	{#if !ready}
		<p class="text-text-muted mt-1 text-sm" data-testid="finalise-disabled">
			{t('adminseason.review.finalise.disabled')}
		</p>
	{/if}
	{#if notice}<p class="text-success mt-2 text-sm" role="status">{notice}</p>{/if}
</Panel>

<ActionDialog
	action="finalise"
	bind:open={confirming}
	fields={{ code: true, understood: true }}
	title={t('adminseason.review.finalise.title')}
	description={t('adminseason.review.finalise.body')}
	confirmLabel={t('adminseason.review.finalise')}
	hidden={{ digest: preview.digest }}
	testid="finalise-form"
/>
