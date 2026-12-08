<script lang="ts">
	import AdminActionForm from '#lib/components/admin/AdminActionForm.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import * as Tooltip from '#lib/components/ui/tooltip/index.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import {
		METRICS,
		ageDays,
		percent,
		seconds,
		stdSeconds,
		type MetricId
	} from '#lib/features/admin/review/model.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import type { AdminFinalistReportModel, FinalistRow } from '#lib/server/portal/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import ActionDialog from './ActionDialog.svelte';

	// The owner's finalist report: the top ten of the official standings and how their games look.
	// None of it is proof: each number comes with what it measures and what is worth a closer look.
	let {
		report,
		opponents,
		names,
		seasonId,
		canDisqualify
	}: {
		report: AdminFinalistReportModel;
		opponents: Record<string, number>;
		names: Record<string, string>;
		seasonId: string;
		canDisqualify: boolean;
	} = $props();
	const { t, locale } = useI18n();

	const name = (id: string) => names[id] ?? id;
	const LABEL: Record<MetricId, TranslationKey> = {
		games: 'adminseason.report.m.games',
		opponents: 'adminseason.report.m.opponents',
		share: 'adminseason.report.m.share',
		repeated: 'adminseason.report.m.repeated',
		short: 'adminseason.report.m.short',
		movetime: 'adminseason.report.m.movetime',
		accuracy: 'adminseason.report.m.accuracy',
		age: 'adminseason.report.m.age',
		overlap: 'adminseason.report.m.overlap'
	};
	const HINT: Record<MetricId, TranslationKey> = {
		games: 'adminseason.report.m.games.hint',
		opponents: 'adminseason.report.m.opponents.hint',
		share: 'adminseason.report.m.share.hint',
		repeated: 'adminseason.report.m.repeated.hint',
		short: 'adminseason.report.m.short.hint',
		movetime: 'adminseason.report.m.movetime.hint',
		accuracy: 'adminseason.report.m.accuracy.hint',
		age: 'adminseason.report.m.age.hint',
		overlap: 'adminseason.report.m.overlap.hint'
	};
	const LOOK: Record<MetricId, TranslationKey> = {
		games: 'adminseason.report.m.games.look',
		opponents: 'adminseason.report.m.opponents.look',
		share: 'adminseason.report.m.share.look',
		repeated: 'adminseason.report.m.repeated.look',
		short: 'adminseason.report.m.short.look',
		movetime: 'adminseason.report.m.movetime.look',
		accuracy: 'adminseason.report.m.accuracy.look',
		age: 'adminseason.report.m.age.look',
		overlap: 'adminseason.report.m.overlap.look'
	};

	const overlapsOf = (id: string) =>
		report.sessionOverlaps
			.filter((o) => o.a === id || o.b === id)
			.map((o) => name(o.a === id ? o.b : o.a));

	let notice = $state('');
	let dqTarget = $state<FinalistRow | null>(null);
	let dqOpen = $state(false);

	/** Hands the PGN text the action returned to the browser as a file. */
	function download(data: unknown) {
		const { filename, pgn, games } = data as { filename: string; pgn: string; games: number };
		notice = t('adminseason.report.pgn.done', { count: games });
		const url = URL.createObjectURL(new Blob([pgn], { type: 'application/x-chess-pgn' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = filename;
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
</script>

{#snippet metricHead(id: MetricId)}
	<span class="inline-flex items-center gap-1">
		{t(LABEL[id])}
		<Tooltip.Root>
			<Tooltip.Trigger
				class="text-text-muted border-border inline-flex size-5 items-center justify-center rounded-full border text-[11px] font-bold"
				aria-label={t('adminseason.report.explain', { metric: t(LABEL[id]) })}
			>
				i
			</Tooltip.Trigger>
			<Tooltip.Content>{t(HINT[id])}</Tooltip.Content>
		</Tooltip.Root>
	</span>
{/snippet}

<Panel title={t('adminseason.report.title')} testid="finalist-report">
	<p class="text-text-muted mb-3 max-w-[75ch] text-sm">{t('adminseason.report.intro')}</p>
	{#if report.frozenAt !== null}
		<p class="text-text-muted mb-3 text-xs">
			{t('adminseason.report.games', { count: report.gamesAnalysed })}
			{#if report.skippedGameIds.length > 0}
				· {t('adminseason.report.skipped', { count: report.skippedGameIds.length })}
			{/if}
		</p>
	{/if}

	<details class="bg-surface-2 mb-4 rounded-2xl p-3 text-sm" data-testid="look-for">
		<summary class="text-text cursor-pointer font-medium"
			>{t('adminseason.report.look.title')}</summary
		>
		<dl class="mt-3 grid gap-3">
			{#each METRICS as id (id)}
				<div>
					<dt class="text-text font-medium">{t(LABEL[id])}</dt>
					<dd class="text-text-muted">{t(LOOK[id])}</dd>
				</div>
			{/each}
		</dl>
		<p class="text-text-muted mt-3">{t('adminseason.report.look.caution')}</p>
	</details>

	{#if report.finalists.length === 0}
		<p class="text-text-muted text-sm">{t('adminseason.report.empty')}</p>
	{:else}
		<Tooltip.Provider delayDuration={150}>
			<ul class="grid gap-4" data-testid="finalists">
				{#each report.finalists as finalist (finalist.userId)}
					{@const stats = finalist.stats}
					<li class="border-border rounded-2xl border p-4" data-testid="finalist">
						<div class="flex flex-wrap items-start justify-between gap-3">
							<div>
								<h3 class="text-text text-base">
									<span class="text-text-muted tabular-nums"
										>{finalist.rank}.</span
									>
									{finalist.username}
									{#if finalist.title}<span class="text-text-muted text-xs"
											>{finalist.title}</span
										>{/if}
								</h3>
								<p class="text-text-muted text-sm tabular-nums">
									{t('adminseason.report.points', {
										points: finalist.points.toFixed(2)
									})}
									{#if finalist.disabled || finalist.tosViolation}
										· <span class="text-danger font-medium"
											>{t('adminseason.participants.lichessFlag')}</span
										>
									{/if}
								</p>
							</div>
							<div class="flex flex-wrap gap-2">
								<AdminActionForm
									action={actionUrl('pgn', locale)}
									onsuccess={download}
								>
									{#snippet children({ busy })}
										<input
											type="hidden"
											name="userId"
											value={finalist.userId}
										/>
										<SuiButton
											type="submit"
											variant="outline"
											size="sm"
											loading={busy}
											data-testid="finalist-pgn"
										>
											{t('adminseason.report.pgn')}
										</SuiButton>
									{/snippet}
								</AdminActionForm>
								{#if canDisqualify}
									<SuiButton
										variant="outline"
										size="sm"
										color="error"
										onclick={() => {
											dqTarget = finalist;
											dqOpen = true;
										}}
										data-testid="finalist-dq"
									>
										{t('adminseason.participants.disqualify')}
									</SuiButton>
								{/if}
							</div>
						</div>

						<dl class="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
							<div>
								<dt class="text-text-muted">{@render metricHead('games')}</dt>
								<dd class="tabular-nums">
									{t('adminseason.report.gamesIn', {
										games: stats.games,
										tournaments: stats.tournaments
									})}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('opponents')}</dt>
								<dd class="tabular-nums">{opponents[finalist.userId] ?? 0}</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('share')}</dt>
								<dd class="tabular-nums">
									{#if stats.mostFrequentOpponent}
										{percent(stats.mostFrequentShare)}
										({name(stats.mostFrequentOpponent.opponentId)} ×{stats
											.mostFrequentOpponent.games})
									{:else}-{/if}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('repeated')}</dt>
								<dd>
									{#if stats.repeatedOpponents.length === 0}
										{t('adminseason.none')}
									{:else}
										{stats.repeatedOpponents
											.map((o) => `${name(o.opponentId)} ×${o.games}`)
											.join(', ')}
									{/if}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('short')}</dt>
								<dd>
									{#if stats.shortWins.length === 0}
										{t('adminseason.none')}
									{:else}
										{stats.shortWins
											.map((s) => `${name(s.loserId)} ×${s.gameIds.length}`)
											.join(', ')}
									{/if}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('movetime')}</dt>
								<dd class="tabular-nums">
									{#if stats.moveTimeCount === 0}-{:else}
										{t('adminseason.report.movetime', {
											mean: seconds(stats.moveTimeMeanMs),
											sd: stdSeconds(stats.moveTimeVarianceMs2),
											count: stats.moveTimeCount
										})}
									{/if}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('accuracy')}</dt>
								<dd class="tabular-nums">
									{#if stats.accuracy.games === 0}-{:else}
										{t('adminseason.report.accuracy', {
											mean: stats.accuracy.mean?.toFixed(1) ?? '-',
											games: stats.accuracy.games
										})}
									{/if}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('age')}</dt>
								<dd class="tabular-nums">
									{#if ageDays(finalist.accountCreatedAt, report.serverNow) === null}-{:else}
										{t('adminseason.report.days', {
											days:
												ageDays(
													finalist.accountCreatedAt,
													report.serverNow
												) ?? 0
										})}
									{/if}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted">{@render metricHead('overlap')}</dt>
								<dd>
									{#if overlapsOf(finalist.userId).length === 0}
										{t('adminseason.none')}
									{:else}
										<span class="text-warn font-medium"
											>{overlapsOf(finalist.userId).join(', ')}</span
										>
									{/if}
								</dd>
							</div>
						</dl>
					</li>
				{/each}
			</ul>
		</Tooltip.Provider>

		{#if report.commonOpponents.length > 0}
			<details class="mt-4 text-sm">
				<summary class="text-text-muted cursor-pointer">
					{t('adminseason.report.common', { count: report.commonOpponents.length })}
				</summary>
				<ul class="text-text-muted mt-2 grid gap-1">
					{#each report.commonOpponents as pair (`${pair.a}:${pair.b}`)}
						<li>
							{t('adminseason.report.commonPair', {
								a: name(pair.a),
								b: name(pair.b),
								count: pair.opponentIds.length
							})}
						</li>
					{/each}
				</ul>
			</details>
		{/if}
	{/if}
	{#if notice}<p class="text-success mt-3 text-sm" role="status">{notice}</p>{/if}
</Panel>

<ActionDialog
	action="disqualify"
	bind:open={dqOpen}
	fields={{ reason: true, code: true }}
	title={t('adminseason.participants.disqualify.title', { name: dqTarget?.username ?? '' })}
	description={t('adminseason.participants.disqualify.body')}
	confirmLabel={t('adminseason.participants.disqualify')}
	hidden={{ seasonId, userId: dqTarget?.userId ?? '' }}
	testid="finalist-dq-form"
/>
