<script lang="ts">
	import { enhance } from '$app/forms';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import TrophyIcon from '@lucide/svelte/icons/trophy';
	import { onMount } from 'svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { createParticipationQuery } from '#lib/features/account/query.svelte.js';
	import { formatDateTimeIct } from '#lib/features/account/format.js';
	import type { ParticipationView } from '#lib/features/account/types.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { leaveSchema } from '#lib/schemas/account.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiCheckbox } from '#lib/sui/checkbox/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import LoginLink from './LoginLink.svelte';
	import SignOut from './SignOut.svelte';
	import StateBlock from './StateBlock.svelte';

	// `/me`: the signed-in player's summary. The page is anonymous HTML; this component asks
	// `/api/me/participation` after load, so nothing personal is ever cached.
	const { t, locale, localized } = useI18n();
	const query = createParticipationQuery();
	const leaveForm = createSuiForm(leaveSchema);

	let leftNote = $state<'refreshed' | 'queued' | null>(null);

	onMount(() => void query.refresh());

	const NOT_COUNTED = new Set([
		'not_portal',
		'not_finished',
		'past_closing_cap',
		'not_finalized',
		'before_season_start',
		'after_season_end',
		'out_of_scope',
		'below_min_field',
		'not_active',
		'excluded',
		'not_played',
		'bracket_void',
		'bracket_pending',
		'weekly_cap',
		'beyond_best_n'
	]);
	const reasonText = (reason: string | null): string =>
		t(
			`account.notCounted.${reason && NOT_COUNTED.has(reason) ? reason : 'other'}` as TranslationKey
		);

	const points = (n: number): string =>
		new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'vi-VN', {
			maximumFractionDigits: 1
		}).format(n);

	const out = (view: ParticipationView): boolean =>
		view.participation?.status === 'removed' || view.participation?.status === 'dq';
</script>

<StateBlock
	state={query.state === 'loading' ? 'loading' : query.state === 'error' ? 'error' : 'ready'}
	onretry={() => void query.retry()}
>
	{#snippet skeleton()}
		<div class="grid gap-4">
			<SuiSkeleton class="h-24 w-full rounded-(--radius-card)" />
			<SuiSkeleton class="h-32 w-full rounded-(--radius-card)" />
			<SuiSkeleton class="h-40 w-full rounded-(--radius-card)" />
		</div>
	{/snippet}

	{#if query.state === 'unauthenticated' || !query.view}
		<div
			class="bg-surface border-border rounded-(--radius-card) border p-6 text-center"
			style="box-shadow: var(--shadow-card)"
			data-testid="me-signed-out"
		>
			<h2 class="text-text">{t('account.me.signedOut.title')}</h2>
			<p class="text-text-muted mx-auto mt-2 max-w-[32rem]">
				{t('account.me.signedOut.body')}
			</p>
			<div class="mt-5 flex justify-center">
				<LoginLink returnTo={localized('/me')} />
			</div>
		</div>
	{:else}
		{@const view = query.view}
		{@const mine = view.participation}
		{@const player = view.player}
		<div class="grid gap-4 lg:grid-cols-[1fr_2fr]" data-testid="me-signed-in">
			<!-- identity and participation -->
			<div class="grid content-start gap-4">
				<section
					class="bg-surface border-border rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
					aria-labelledby="me-name"
				>
					<div class="flex items-center gap-3">
						<span
							class="bg-surface-2 text-text grid size-12 place-items-center rounded-full text-lg font-bold"
							aria-hidden="true"
						>
							{view.user.username.slice(0, 1).toUpperCase()}
						</span>
						<div class="min-w-0">
							<h2 id="me-name" class="text-text truncate text-lg">
								{#if view.user.title}<span class="text-gold">{view.user.title}</span
									>{/if}
								{view.user.username}
							</h2>
							<a
								class="text-text-muted text-sm underline"
								href="https://lichess.org/@/{encodeURIComponent(
									view.user.username
								)}"
								target="_blank"
								rel="noopener noreferrer"
							>
								{t('account.me.lichess')}
								<ExternalLinkIcon class="inline size-3.5" aria-hidden="true" />
							</a>
						</div>
					</div>
					<div class="mt-4"><SignOut returnTo={localized('/')} /></div>
				</section>

				<section
					class="bg-surface border-border rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
					aria-labelledby="me-status"
				>
					<h2 id="me-status" class="text-text text-lg">{t('account.me.status.title')}</h2>
					{#if mine}
						<p class="mt-2 flex flex-wrap items-center gap-2">
							<Badge variant={out(view) ? 'outline' : 'secondary'}>
								{t(`account.me.status.${mine.status}` as TranslationKey)}
							</Badge>
							{#if mine.band}
								<Badge variant="outline">
									{t('account.me.band', { band: mine.band })}
									{#if mine.bandProvisional}
										<span title={t('account.me.band.provisionalHint')}
											>· {t('account.me.band.provisional')}</span
										>
									{/if}
								</Badge>
							{/if}
						</p>
						<p class="text-text-muted mt-3" data-testid="me-next">
							{t(
								`account.next.${mine.nextStep.replace('participation.next.', '')}` as TranslationKey
							)}
						</p>
						{#if mine.nextStep === 'participation.next.removed'}
							<p class="text-text-muted mt-2 text-sm">
								{t('account.me.removed.body')}
							</p>
						{:else if mine.nextStep === 'participation.next.disqualified'}
							<p class="text-text-muted mt-2 text-sm">{t('account.me.dq.body')}</p>
						{/if}
						{#if view.season?.teamUrl && mine.nextStep === 'participation.next.play'}
							<div class="mt-4">
								<SuiButton
									href={view.season.teamUrl}
									target="_blank"
									rel="noopener noreferrer"
									class="min-h-11"
								>
									{t('account.join.done.cta')}
								</SuiButton>
							</div>
						{:else if mine.nextStep === 'participation.next.join_team' || mine.nextStep === 'participation.next.await_approval'}
							<div class="mt-4">
								<SuiButton
									href={localized('/join')}
									variant="outline"
									class="min-h-11"
								>
									{t('account.me.status.open')}
								</SuiButton>
							</div>
						{/if}
					{:else}
						<p class="text-text-muted mt-2">{t('account.me.status.none')}</p>
						<div class="mt-4">
							{#if view.season?.joinable}
								<SuiButton href={localized('/join')} class="min-h-11">
									{t('account.me.join')}
								</SuiButton>
							{:else}
								<p class="text-text-muted text-sm">
									{t('account.join.closed.body')}
								</p>
							{/if}
						</div>
					{/if}
				</section>
			</div>

			<div class="grid content-start gap-4">
				{#if leftNote}
					<Alert data-testid="me-left" role="status">
						<AlertDescription
							>{t(`account.me.leave.${leftNote}` as TranslationKey)}</AlertDescription
						>
					</Alert>
				{/if}

				{#if mine?.needsReacceptance}
					<Alert data-testid="me-reaccept">
						<AlertTitle>{t('account.me.reaccept.title')}</AlertTitle>
						<AlertDescription>
							<p>
								{t('account.me.reaccept.body', {
									version: view.rulesVersion ?? ''
								})}
							</p>
							<div class="mt-3">
								<SuiButton href={localized('/join')} class="min-h-11">
									{t('account.me.reaccept.cta')}
								</SuiButton>
							</div>
						</AlertDescription>
					</Alert>
				{/if}

				{#if view.flagged && !out(view)}
					<Alert data-testid="me-flagged">
						<AlertTitle>{t('account.me.flagged.title')}</AlertTitle>
						<AlertDescription>{t('account.me.flagged.body')}</AlertDescription>
					</Alert>
				{/if}

				{#if view.appealSeason && (view.appealOpen || view.appeal)}
					<Alert data-testid="me-appeal">
						<AlertTitle>{t('account.me.appeal.title')}</AlertTitle>
						<AlertDescription>
							<p>
								{view.appeal
									? t(
											`account.appeal.status.${view.appeal.status}` as TranslationKey
										)
									: t('account.me.appeal.body')}
							</p>
							<div class="mt-3">
								<SuiButton
									href={localized('/appeal')}
									variant="outline"
									class="min-h-11"
								>
									{t('account.me.appeal.cta')}
								</SuiButton>
							</div>
						</AlertDescription>
					</Alert>
				{:else if out(view)}
					<Alert data-testid="me-appeal-path">
						<AlertTitle>{t('account.me.appeal.pathTitle')}</AlertTitle>
						<AlertDescription>{t('account.me.appeal.path')}</AlertDescription>
					</Alert>
				{/if}

				<section
					class="bg-surface border-border rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
					aria-labelledby="me-rank"
				>
					<h2 id="me-rank" class="text-text text-lg">{t('account.me.rank.title')}</h2>
					{#if player?.season}
						{@const s = player.season}
						<dl class="mt-3 grid grid-cols-3 gap-3 text-center" data-testid="me-rank">
							<div>
								<dt class="text-text-muted text-xs">{t('account.me.rank.rank')}</dt>
								<dd class="text-text text-2xl font-extrabold tabular-nums">
									{s.rank === null ? '–' : `#${s.rank}`}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted text-xs">
									{t('account.me.rank.points')}
								</dt>
								<dd class="text-text text-2xl font-extrabold tabular-nums">
									{points(s.points)}
								</dd>
							</div>
							<div>
								<dt class="text-text-muted text-xs">
									{t('account.me.rank.counted')}
								</dt>
								<dd class="text-text text-2xl font-extrabold tabular-nums">
									{s.countedCount}
								</dd>
							</div>
						</dl>
						{#if s.rank === null}
							<p class="text-text-muted mt-3 text-sm">
								{t('account.me.rank.unranked')}
							</p>
						{/if}
						{#if s.computedAt}
							<p class="text-text-muted mt-3 text-xs">
								{t('account.me.rank.asOf', {
									time: formatDateTimeIct(s.computedAt, locale)
								})}
							</p>
						{/if}
					{:else}
						<p class="text-text-muted mt-2">{t('account.me.rank.empty')}</p>
					{/if}
				</section>

				<section
					class="bg-surface border-border rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
					aria-labelledby="me-results"
				>
					<h2 id="me-results" class="text-text text-lg">
						{t('account.me.results.title')}
					</h2>
					{#if player?.season && player.season.results.length > 0}
						<ol class="mt-3 grid gap-2" data-testid="me-results">
							{#each player.season.results as r (r.tournamentId)}
								<li
									class="border-border flex min-h-11 items-center justify-between gap-3 border-b pb-2 last:border-0"
								>
									<span class="min-w-0">
										<span class="text-text block truncate font-semibold"
											>{r.name}</span
										>
										<span class="text-text-muted block text-xs">
											{r.rank === null
												? t('account.me.results.unranked')
												: t('account.me.results.place', {
														rank: r.rank,
														field: r.field
													})}
										</span>
									</span>
									<span class="text-right">
										<span class="text-text block font-bold tabular-nums"
											>{points(r.points)}</span
										>
										<span class="text-text-muted block text-xs">
											{r.counted
												? t('account.me.results.counted')
												: reasonText(r.notCountedReason)}
										</span>
									</span>
								</li>
							{/each}
						</ol>
					{:else}
						<p class="text-text-muted mt-2">{t('account.me.results.empty')}</p>
					{/if}
				</section>

				<section
					class="bg-surface border-border rounded-(--radius-card) border p-5"
					style="box-shadow: var(--shadow-card)"
					aria-labelledby="me-trophies"
				>
					<h2 id="me-trophies" class="text-text text-lg">
						{t('account.me.trophies.title')}
					</h2>
					{#if player && player.trophies.length > 0}
						<ul class="mt-3 flex flex-wrap gap-3" data-testid="me-trophies">
							{#each player.trophies as trophy (trophy.seasonId)}
								<li
									class="bg-surface-2 flex items-center gap-2 rounded-2xl px-4 py-3"
								>
									<TrophyIcon class="text-gold size-5" aria-hidden="true" />
									<span>
										<b class="text-text block"
											>{t('account.me.trophies.place', {
												rank: trophy.rank
											})}</b
										>
										<span class="text-text-muted text-xs"
											>{trophy.seasonName}</span
										>
									</span>
								</li>
							{/each}
						</ul>
					{:else}
						<p class="text-text-muted mt-2">{t('account.me.trophies.empty')}</p>
					{/if}
				</section>

				{#if mine && (mine.status === 'pending' || mine.status === 'active') && view.season?.joinable}
					<details class="bg-surface border-border rounded-(--radius-card) border p-5">
						<summary class="text-text min-h-11 cursor-pointer font-semibold">
							{t('account.me.leave.title')}
						</summary>
						<p class="text-text-muted mt-2 text-sm">{t('account.me.leave.body')}</p>
						<SuiForm
							form={leaveForm}
							method="POST"
							action="?/leave"
							showFormErrors
							formErrorTitle={t('account.form.problem')}
							class="mt-3 grid gap-3"
							{@attach suiEnhance(leaveForm, enhance, {
								invalidateAll: false,
								onsuccess: (result) => {
									const note = (
										result.data as
											{ followUp?: 'refreshed' | 'queued' } | undefined
									)?.followUp;
									leftNote = note ?? 'queued';
									void query.refresh();
								}
							})}
						>
							<SuiCheckbox
								field={leaveForm.fields.confirm}
								label={t('account.me.leave.confirm')}
							/>
							<div>
								<SuiButton
									type="submit"
									variant="destructive"
									class="min-h-11"
									loading={leaveForm.isSubmitting}
								>
									{t('account.me.leave.submit')}
								</SuiButton>
							</div>
						</SuiForm>
					</details>
				{/if}
			</div>
		</div>
	{/if}
</StateBlock>
