<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import Panel from '#lib/components/admin/Panel.svelte';
	import StepUpPrompt from '#lib/components/admin/StepUpPrompt.svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { actionUrl, ictLocalToUtcMs, utcMsToIctLocal } from '#lib/features/admin/format.js';
	import {
		PENDING_KEYS,
		PLAN_ERROR_KEYS,
		formatClock
	} from '#lib/features/admin/seasons/plan.js';
	import { postAction } from '#lib/features/admin/seasons/post.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PlannedRow } from '#lib/schemas/admin-season.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import { SuiInput } from '#lib/sui/input/index.js';
	import { suiMobileQuery } from '#lib/sui/mobile.svelte.js';
	import type { DryRun, PlannerView } from '#lib/features/admin/seasons/schedule.server.js';
	import AdminTime from './AdminTime.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';

	// The schedule planner: what `planSeasonSchedule` proposes from the season's templates as a
	// dated list. Each row can be left out or edited, "Check" asks the organizer's own validation
	// what creating them would do (weekly cap, closing cap, Lichess daily quota), and "Create on
	// Lichess" sends the rows one at a time, showing each answer. Sending a row again never
	// duplicates it: the organizer keeps one intent per season, kind, start and name.
	let { planner }: { planner: PlannerView } = $props();
	const { t, locale } = useI18n();
	const mobile = suiMobileQuery();

	interface Draft {
		key: string;
		include: boolean;
		name: string;
		local: string;
		length: number;
	}
	const toDraft = (row: PlannerView['rows'][number]): Draft => ({
		key: row.key,
		include: true,
		name: row.name,
		local: utcMsToIctLocal(row.startsAt),
		length: row.kind === 'arena' ? (row.minutes ?? 0) : (row.rounds ?? 0)
	});

	let drafts = $state<Draft[]>([]);
	let dry = $state<DryRun | null>(null);
	$effect(() => {
		drafts = planner.rows.map(toDraft);
		dry = planner.dryRun;
	});

	/** The row as it stands now (edits applied), in the shape the server takes. */
	function rowOf(draft: Draft): PlannedRow | null {
		const base = planner.rows.find((r) => r.key === draft.key);
		const startsAt = ictLocalToUtcMs(draft.local);
		if (!base || startsAt === null) return null;
		const { key: _key, createOnDay: _day, endsAt: _end, ...rest } = base;
		return {
			...rest,
			name: draft.name.trim(),
			startsAt,
			...(base.kind === 'arena' ? { minutes: draft.length } : { rounds: draft.length })
		};
	}
	const included = $derived(drafts.filter((d) => d.include));

	// --- dry run ---
	let checking = $state(false);
	let checkError = $state<string | null>(null);
	async function check() {
		checking = true;
		checkError = null;
		const rows = included.map(rowOf).filter((row): row is PlannedRow => row !== null);
		const body = new FormData();
		body.set('rows', JSON.stringify(rows));
		const result = await postAction<{ dryRun: DryRun }>(actionUrl('plan', locale), body);
		checking = false;
		if (result.type === 'success') dry = result.data.dryRun;
		else if (result.type === 'step_up') await verify();
		else checkError = t('adminseason.plan.checkFailed');
	}

	// --- creation, row by row ---
	type Outcome = {
		name: string;
		state: 'waiting' | 'running' | 'done';
		text: string;
		tone: 'ok' | 'warn' | 'bad' | 'muted';
	};
	let outcomes = $state<Outcome[]>([]);
	let running = $state(false);
	let confirming = $state(false);
	let prompting = $state(false);
	let resolveStepUp: ((verified: boolean) => void) | null = null;

	const verify = (): Promise<boolean> =>
		new Promise((resolve) => {
			resolveStepUp = resolve;
			prompting = true;
		});

	const errorsText = (detail: string | null): string =>
		(detail ?? '')
			.split(', ')
			.filter((code) => code !== '')
			.map((code) => (code in PLAN_ERROR_KEYS ? t(PLAN_ERROR_KEYS[code]!) : code))
			.join('; ');

	async function sendRow(
		row: PlannedRow
	): Promise<Pick<Outcome, 'text' | 'tone'> & { stop?: boolean }> {
		const body = new FormData();
		body.set('row', JSON.stringify(row));
		for (;;) {
			const result = await postAction<{
				result: { status: string; detail: string | null };
			}>(actionUrl('createTournament', locale), body);
			if (result.type === 'step_up') {
				if (await verify()) continue;
				return { text: t('adminseason.plan.stepUpCancelled'), tone: 'warn' };
			}
			if (result.type === 'failure') {
				return {
					text: result.messages.join(' ') || t('adminseason.err.generic'),
					tone: 'bad'
				};
			}
			if (result.type === 'error') return { text: t('adminseason.err.generic'), tone: 'bad' };
			const { status, detail } = result.data.result;
			if (status === 'unavailable') {
				return { text: t('adminseason.err.sync_not_running'), tone: 'bad', stop: true };
			}
			if (status === 'confirmed')
				return { text: t('adminseason.plan.result.confirmed'), tone: 'ok' };
			if (status === 'pending') {
				return {
					text: t('adminseason.plan.result.pending', {
						reason:
							detail && detail in PENDING_KEYS
								? t(PENDING_KEYS[detail]!)
								: (detail ?? '')
					}),
					tone: 'warn'
				};
			}
			if (status === 'refused') {
				return {
					text: t('adminseason.plan.result.refused', { why: errorsText(detail) }),
					tone: 'bad'
				};
			}
			return {
				text: t('adminseason.plan.result.failed', { error: detail ?? '' }),
				tone: 'bad'
			};
		}
	}

	async function create() {
		confirming = false;
		running = true;
		const rows = included.map(rowOf).filter((row): row is PlannedRow => row !== null);
		outcomes = rows.map((row) => ({
			name: row.name,
			state: 'waiting',
			text: '',
			tone: 'muted'
		}));
		for (const [index, row] of rows.entries()) {
			outcomes[index] = { ...outcomes[index]!, state: 'running' };
			const { stop, ...done } = await sendRow(row);
			outcomes[index] = { name: row.name, state: 'done', ...done };
			if (stop) break;
		}
		running = false;
		await invalidateAll();
	}

	const dayLabel = (ms: number) =>
		new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
			weekday: 'short',
			timeZone: 'Asia/Ho_Chi_Minh'
		}).format(ms);

	const checkOf = (key: string) => dry?.checks.find((c) => c.key === key);
</script>

{#snippet verdict(key: string)}
	{@const check = checkOf(key)}
	{#if check === undefined}
		<span class="text-text-muted text-xs">-</span>
	{:else if check.errors.length === 0}
		<StatusPill tone="ok">{t('adminseason.plan.ok')}</StatusPill>
	{:else}
		<span class="text-danger text-xs" data-testid="row-errors">
			{check.errors
				.map((code) => (code in PLAN_ERROR_KEYS ? t(PLAN_ERROR_KEYS[code]!) : code))
				.join('; ')}
		</span>
	{/if}
{/snippet}

<Panel title={t('adminseason.plan.title')} testid="planner">
	<p class="text-text-muted mb-4 max-w-[70ch] text-sm">{t('adminseason.plan.intro')}</p>

	{#if !planner.creatable}
		<p class="text-text-muted text-sm">{t('adminseason.plan.closed')}</p>
	{:else}
		{#if planner.rows.length === 0}
			<p class="text-text-muted text-sm" data-testid="plan-empty">
				{t('adminseason.plan.empty')}
			</p>
		{:else if mobile.current}
			<ul class="grid gap-3" aria-label={t('adminseason.plan.title')}>
				{#each drafts as draft (draft.key)}
					{@const row = planner.rows.find((r) => r.key === draft.key)!}
					<li class="border-border rounded-2xl border p-3" data-testid="plan-row">
						<div class="flex items-center justify-between gap-2">
							<SuiCheckbox
								bind:checked={draft.include}
								label={t('adminseason.plan.include')}
							/>
							{@render verdict(draft.key)}
						</div>
						<div class="mt-3 grid gap-3">
							<SuiInput
								bind:value={draft.name}
								label={t('adminseason.plan.col.name')}
								maxlength={30}
							/>
							<SuiInput
								bind:value={draft.local}
								type="datetime-local"
								label={t('adminseason.plan.col.start')}
							/>
							<SuiInput
								type="number"
								value={String(draft.length)}
								oninput={(event) =>
									(draft.length = Number(event.currentTarget.value))}
								label={row.kind === 'arena'
									? t('adminseason.plan.col.minutes')
									: t('adminseason.plan.col.rounds')}
							/>
							<p class="text-text-muted text-xs">
								{t('adminseason.plan.clock', {
									clock: formatClock(row.limitSeconds, row.incrementSeconds)
								})}
								· {t('adminseason.plan.createOn', { day: row.createOnDay })}
							</p>
						</div>
					</li>
				{/each}
			</ul>
		{:else}
			<div class="overflow-x-auto">
				<table class="w-full text-left text-sm" data-testid="plan-table">
					<caption class="sr-only">{t('adminseason.plan.title')}</caption>
					<thead class="text-text-muted text-xs uppercase">
						<tr>
							<th class="p-2" scope="col">{t('adminseason.plan.include')}</th>
							<th class="p-2" scope="col">{t('adminseason.plan.col.day')}</th>
							<th class="p-2" scope="col">{t('adminseason.plan.col.name')}</th>
							<th class="p-2" scope="col">{t('adminseason.plan.col.start')}</th>
							<th class="p-2" scope="col">{t('adminseason.plan.col.length')}</th>
							<th class="p-2" scope="col">{t('adminseason.plan.col.clock')}</th>
							<th class="p-2" scope="col">{t('adminseason.plan.col.createOn')}</th>
							<th class="p-2" scope="col">{t('adminseason.plan.col.check')}</th>
						</tr>
					</thead>
					<tbody>
						{#each drafts as draft (draft.key)}
							{@const row = planner.rows.find((r) => r.key === draft.key)!}
							<tr class="border-border border-t align-top" data-testid="plan-row">
								<td class="p-2">
									<SuiCheckbox
										bind:checked={draft.include}
										aria-label={t('adminseason.plan.include')}
									/>
								</td>
								<td class="p-2 whitespace-nowrap">
									{dayLabel(row.startsAt)}
									<StatusPill tone="muted">
										{row.kind === 'arena'
											? t('adminseason.plan.arena')
											: t('adminseason.plan.swiss')}
									</StatusPill>
								</td>
								<td class="p-2">
									<SuiInput
										bind:value={draft.name}
										size="sm"
										maxlength={30}
										aria-label={t('adminseason.plan.col.name')}
									/>
								</td>
								<td class="p-2">
									<SuiInput
										bind:value={draft.local}
										type="datetime-local"
										size="sm"
										aria-label={t('adminseason.plan.col.start')}
									/>
								</td>
								<td class="p-2">
									<SuiInput
										type="number"
										size="sm"
										class="w-24"
										value={String(draft.length)}
										oninput={(event) =>
											(draft.length = Number(event.currentTarget.value))}
										aria-label={row.kind === 'arena'
											? t('adminseason.plan.col.minutes')
											: t('adminseason.plan.col.rounds')}
									/>
									<span class="text-text-muted text-xs">
										{row.kind === 'arena'
											? t('adminseason.plan.minutes')
											: t('adminseason.plan.rounds')}
									</span>
								</td>
								<td class="p-2 whitespace-nowrap tabular-nums">
									{formatClock(row.limitSeconds, row.incrementSeconds)}
								</td>
								<td class="p-2 whitespace-nowrap tabular-nums">{row.createOnDay}</td
								>
								<td class="p-2">{@render verdict(draft.key)}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}

		{#if planner.skipped.length > 0}
			<details class="mt-4 text-sm">
				<summary class="text-text-muted cursor-pointer">
					{t('adminseason.plan.skipped', { count: planner.skipped.length })}
				</summary>
				<ul class="text-text-muted mt-2 grid gap-1">
					{#each planner.skipped as skip (skip.name + (skip.startsAt ?? ''))}
						<li>
							{skip.name}
							{#if skip.startsAt !== null}(<AdminTime at={skip.startsAt} />){/if}:
							{skip.reason in PLAN_ERROR_KEYS
								? t(PLAN_ERROR_KEYS[skip.reason]!)
								: skip.reason}
						</li>
					{/each}
				</ul>
			</details>
		{/if}

		{#if dry}
			<div class="bg-surface-2 mt-5 grid gap-3 rounded-2xl p-4 text-sm" data-testid="dry-run">
				<h3 class="text-text text-sm font-semibold">{t('adminseason.plan.dry.title')}</h3>
				<p>
					{t('adminseason.plan.dry.accepted', {
						ok: dry.accepted,
						total: included.length
					})}
				</p>
				<div>
					<p class="text-text font-medium">{t('adminseason.plan.dry.weekly')}</p>
					<ul class="text-text-muted mt-1 grid gap-0.5">
						{#each dry.weeks as week (week.week)}
							<li class={week.count > week.cap ? 'text-danger' : ''}>
								<AdminTime at={week.startsAt} />:
								{t('adminseason.plan.dry.week', {
									count: week.count,
									cap: week.cap
								})}
							</li>
						{/each}
					</ul>
				</div>
				<p class={dry.closing.ok ? '' : 'text-danger'}>
					{t('adminseason.plan.dry.closing')}
					{#if dry.closing.latestEndAt !== null}
						<AdminTime at={dry.closing.latestEndAt} /> / <AdminTime
							at={dry.closing.mustEndAt}
						/>
					{:else}
						-
					{/if}
				</p>
				<p>
					{t('adminseason.plan.dry.quota', {
						used: dry.quota.usedToday,
						rows: dry.quota.rows,
						perDay: dry.quota.perDay,
						days: dry.quota.days
					})}
				</p>
			</div>
		{/if}
		{#if checkError}<p class="text-danger mt-3 text-sm" role="alert">{checkError}</p>{/if}

		<div class="mt-5 flex flex-wrap gap-3">
			<SuiButton
				variant="outline"
				loading={checking}
				disabled={included.length === 0 || running}
				onclick={check}
				data-testid="plan-check"
			>
				{t('adminseason.plan.check')}
			</SuiButton>
			<SuiButton
				loading={running}
				disabled={included.length === 0}
				onclick={() => (confirming = true)}
				data-testid="plan-create"
			>
				{t('adminseason.plan.create', { count: included.length })}
			</SuiButton>
		</div>
	{/if}

	{#if outcomes.length > 0}
		<div class="mt-5" data-testid="plan-progress">
			<h3 class="text-text mb-2 text-sm font-semibold">{t('adminseason.plan.progress')}</h3>
			<ol class="grid gap-1.5 text-sm" aria-live="polite">
				{#each outcomes as outcome, index (index)}
					<li class="flex flex-wrap items-center gap-2" data-testid="plan-outcome">
						<StatusPill tone={outcome.tone}>
							{outcome.state === 'waiting'
								? t('adminseason.plan.state.waiting')
								: outcome.state === 'running'
									? t('adminseason.plan.state.running')
									: t('adminseason.plan.state.done')}
						</StatusPill>
						<span class="text-text">{outcome.name}</span>
						<span class="text-text-muted">{outcome.text}</span>
					</li>
				{/each}
			</ol>
		</div>
	{/if}
</Panel>

<Dialog.Root bind:open={confirming}>
	<Dialog.Content data-testid="plan-confirm-dialog">
		<Dialog.Header>
			<Dialog.Title
				>{t('adminseason.plan.confirm.title', { count: included.length })}</Dialog.Title
			>
			<Dialog.Description>{t('adminseason.plan.confirm.body')}</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer class="gap-2">
			<SuiButton variant="outline" onclick={() => (confirming = false)}>
				{t('adminseason.cancel')}
			</SuiButton>
			<SuiButton onclick={create} data-testid="plan-create-confirm">
				{t('adminseason.plan.confirm.go')}
			</SuiButton>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

{#if prompting}
	<StepUpPrompt
		returnTo={page.url.pathname + page.url.search}
		{locale}
		onverified={() => {
			prompting = false;
			resolveStepUp?.(true);
		}}
		onclose={() => {
			prompting = false;
			resolveStepUp?.(false);
		}}
	/>
{/if}
