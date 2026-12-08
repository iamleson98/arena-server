<script lang="ts">
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import type { AppealContext, PodiumView } from '#lib/features/admin/appeals/context.server.js';
	import {
		APPEAL_STATUS_KEYS,
		APPEAL_STATUS_TONE,
		PARTICIPANT_STATUS_KEYS,
		statusLabel
	} from '#lib/features/admin/seasons/common.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import ActionDialog from './ActionDialog.svelte';
	import AdminTime from './AdminTime.svelte';
	import AppealDecision from './AppealDecision.svelte';
	import PodiumDiff from './PodiumDiff.svelte';
	import StateChip from './StateChip.svelte';

	let { appeals, now, frozen }: { appeals: AppealContext[]; now: number; frozen: boolean } =
		$props();
	const { t } = useI18n();

	const FOLLOW_UP_KEYS = {
		reinstate_participant: 'adminseason.appeals.followup.reinstate_participant',
		clear_flag: 'adminseason.appeals.followup.clear_flag',
		review_standing: 'adminseason.appeals.followup.review_standing'
	} as const satisfies Record<string, TranslationKey>;
	const FOLLOW_UP_BODY = {
		reinstate_participant: 'adminseason.appeals.followup.reinstate_participant.body',
		clear_flag: 'adminseason.appeals.followup.clear_flag.body',
		review_standing: 'adminseason.appeals.followup.review_standing.body'
	} as const satisfies Record<string, TranslationKey>;

	let notice = $state('');
	let applying = $state<AppealContext | null>(null);
	let applyOpen = $state(false);
	const needsCode = $derived(frozen && applying?.proposal?.type === 'reinstate_participant');

	type Report = {
		type: keyof typeof FOLLOW_UP_KEYS;
		changed: boolean;
		closedReports: number;
		lichessFlagStays: boolean;
		podium: { before: PodiumView | null; after: PodiumView | null };
	};
	let report = $state<(Report & { appealId: string }) | null>(null);

	const flagText = (flags: ('disabled' | 'tosViolation')[]) =>
		flags
			.map((flag) =>
				flag === 'disabled'
					? t('adminseason.flag.disabled')
					: t('adminseason.flag.tosViolation')
			)
			.join(', ');
</script>

{#if notice}
	<p class="text-success mb-3 text-sm" role="status" data-testid="appeals-notice">{notice}</p>
{/if}

{#if appeals.length === 0}
	<EmptyNote text={t('adminseason.appeals.empty')} />
{:else}
	<ul class="grid gap-4" data-testid="appeals-list">
		{#each appeals as appeal (appeal.id)}
			<li
				class="bg-surface border-border rounded-(--radius-card) border p-4 md:p-5"
				style="box-shadow: var(--shadow-card)"
				data-testid="appeal"
			>
				<div class="flex flex-wrap items-start justify-between gap-2">
					<div>
						<h2 class="text-text text-base">{appeal.username}</h2>
						<p class="text-text-muted text-sm">
							{t('adminseason.appeals.sent')}: <AdminTime at={appeal.createdAt} />
						</p>
					</div>
					<StateChip
						status={appeal.status}
						keys={APPEAL_STATUS_KEYS}
						tones={APPEAL_STATUS_TONE}
					/>
				</div>

				<blockquote
					class="border-border text-text mt-3 border-l-2 pl-3 text-sm break-words whitespace-pre-wrap"
				>
					{appeal.text}
				</blockquote>

				<dl class="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
					<dt class="text-text-muted">{t('adminseason.appeals.standing')}</dt>
					<dd class="tabular-nums">
						{appeal.standing
							? `${appeal.standing.rank} · ${appeal.standing.points.toFixed(2)}`
							: t('adminseason.appeals.unranked')}
					</dd>
					<dt class="text-text-muted">{t('adminseason.appeals.participant')}</dt>
					<dd>
						{appeal.participant
							? statusLabel(t, PARTICIPANT_STATUS_KEYS, appeal.participant.status)
							: '-'}
						{#if appeal.participant?.reason}({appeal.participant.reason}){/if}
					</dd>
					<dt class="text-text-muted">{t('adminseason.appeals.deadline')}</dt>
					<dd>
						<AdminTime at={appeal.deadlineAt} />
						{#if appeal.status === 'open' && appeal.deadlineAt <= now}
							<span class="text-warn text-xs">{t('adminseason.appeals.late')}</span>
						{/if}
					</dd>
				</dl>

				{#if appeal.status === 'open'}
					<AppealDecision
						appealId={appeal.id}
						ondecided={(next) =>
							(notice = next
								? t('adminseason.appeals.decided.followUp')
								: t('adminseason.appeals.decided'))}
					/>
				{:else if appeal.reply}
					<div class="bg-surface-2 mt-4 rounded-2xl p-3 text-sm">
						<b class="text-text">{t('adminseason.appeals.reply')}</b>
						<p class="text-text-muted mt-1 break-words whitespace-pre-wrap">
							{appeal.reply}
						</p>
						{#if appeal.decidedAt}
							<p class="text-text-muted mt-1 text-xs">
								{appeal.decidedBy} · <AdminTime at={appeal.decidedAt} />
							</p>
						{/if}
					</div>
				{/if}

				{#if appeal.proposal}
					{@const proposal = appeal.proposal}
					<div
						class="border-warn/50 mt-4 grid gap-3 rounded-2xl border p-4"
						data-testid="appeal-proposal"
					>
						<h3 class="text-text text-sm font-semibold">
							{t('adminseason.appeals.proposal')}
						</h3>
						<p class="text-sm">
							<b class="text-text">{t(FOLLOW_UP_KEYS[proposal.type])}</b>
						</p>
						<p class="text-text-muted text-sm">{t(FOLLOW_UP_BODY[proposal.type])}</p>
						{#if proposal.lichessFlags.length > 0}
							<p class="text-warn text-sm" data-testid="lichess-binding">
								{t('adminseason.appeals.lichessBinding', {
									flags: flagText(proposal.lichessFlags)
								})}
							</p>
						{/if}
						<PodiumDiff before={proposal.before} after={proposal.after} />
						<div>
							<SuiButton
								onclick={() => {
									applying = appeal;
									applyOpen = true;
								}}
								data-testid="appeal-apply"
							>
								{t('adminseason.appeals.apply')}
							</SuiButton>
						</div>
					</div>
				{:else if appeal.followUpDone}
					<p class="text-text-muted mt-3 text-sm" data-testid="appeal-followup-done">
						{t('adminseason.appeals.followup.done')}
					</p>
				{/if}

				{#if report && report.appealId === appeal.id}
					<div
						class="bg-surface-2 mt-3 grid gap-2 rounded-2xl p-3 text-sm"
						role="status"
						data-testid="appeal-report"
					>
						<b class="text-text">{t('adminseason.appeals.report.title')}</b>
						<PodiumDiff before={report.podium.before} after={report.podium.after} />
						{#if report.lichessFlagStays}
							<p class="text-warn">{t('adminseason.appeals.report.flagStays')}</p>
						{/if}
					</div>
				{/if}
			</li>
		{/each}
	</ul>
{/if}

<!-- the dialog's form is built from what it asks: a reinstatement in review asks for the code -->
{#key needsCode}
	<ActionDialog
		action="followUp"
		bind:open={applyOpen}
		destructive={false}
		fields={{ code: needsCode }}
		title={t('adminseason.appeals.apply.title')}
		description={applying?.proposal ? t(FOLLOW_UP_BODY[applying.proposal.type]) : ''}
		confirmLabel={t('adminseason.appeals.apply')}
		hidden={{ appealId: applying?.id ?? '', type: applying?.proposal?.type ?? '' }}
		testid="appeal-apply-form"
		onsuccess={(data) => {
			const body = data as Report;
			report = { ...body, appealId: applying?.id ?? '' };
			notice = t('adminseason.appeals.applied');
		}}
	/>
{/key}
