<script lang="ts">
	import { goto } from '$app/navigation';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import XIcon from '@lucide/svelte/icons/x';
	import { onMount, untrack } from 'svelte';
	import { fade, fly } from 'svelte/transition';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { createParticipationQuery } from '#lib/features/account/query.svelte.js';
	import { clearInvite, readInvite } from '#lib/features/join/invite.js';
	import {
		STEPS,
		allPass,
		anyFail,
		requirementsOf,
		stageIndex,
		stageOf,
		teamState
	} from '#lib/features/join/steps.js';
	import type { Block } from '#lib/features/rules/markdown.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import Checklist from './Checklist.svelte';
	import LoginLink from './LoginLink.svelte';
	import RulesStep from './RulesStep.svelte';
	import StateBlock from './StateBlock.svelte';

	// The join flow (DESIGN section 4): a bottom sheet on a phone, a dialog on a desktop. The page
	// around it is anonymous and cacheable; everything personal comes from `/api/me/participation`.
	let { rules }: { rules: { version: string; effectiveAt: number; blocks: Block[] } | null } =
		$props();

	const { t, localized } = useI18n();
	const query = createParticipationQuery();

	let open = $state(true);
	let checked = $state(false);
	let initialInvite = $state('');
	let rechecked = false;

	const reduced = (): boolean =>
		typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

	const view = $derived(query.state === 'ready' ? query.view : null);
	const stage = $derived(stageOf({ view, checked }));
	const index = $derived(stageIndex(stage));
	const showStepper = $derived(
		stage === 'done' || STEPS.includes(stage as (typeof STEPS)[number])
	);
	const season = $derived(view?.season ?? null);

	onMount(() => {
		initialInvite = readInvite();
		void query.refresh();
	});

	// the team step waits for the organizer: poll while it is on screen (and while the profile is
	// being read for the checklist); the poller pauses with the tab and backs off on errors
	$effect(() => {
		const waiting =
			stage === 'team' || (stage === 'eligibility' && view !== null && !view.profileFresh);
		if (!waiting) return;
		return untrack(() => query.poll());
	});

	// the mirrored profile is too old: ask once for a fresh read
	$effect(() => {
		if (stage === 'eligibility' && view !== null && !view.profileFresh && !rechecked) {
			rechecked = true;
			void requestRecheck();
		}
	});

	async function requestRecheck(): Promise<void> {
		try {
			await fetch('?/recheck', {
				method: 'POST',
				body: new FormData(),
				headers: { 'x-sveltekit-action': 'true' }
			});
		} catch {
			// the poll keeps trying; nothing to show for a failed nudge
		}
	}

	async function recheckNow(): Promise<void> {
		await requestRecheck();
		await query.refresh();
	}

	async function joined(): Promise<void> {
		clearInvite();
		await query.refresh();
	}

	const stepLabel = (step: (typeof STEPS)[number]): string =>
		t(`account.join.step.${step}` as TranslationKey);
	const done = $derived(stage === 'done');
	const dur = (ms: number): number => (reduced() ? 0 : ms);
</script>

<Dialog.Root bind:open onOpenChangeComplete={(isOpen) => !isOpen && goto(localized('/'))}>
	<Dialog.Content
		showCloseButton={false}
		tabindex={-1}
		onOpenAutoFocus={(event) => {
			// land on the sheet, not on the close button (which would show a focus ring at once)
			event.preventDefault();
			(event.currentTarget as HTMLElement | null)?.focus();
		}}
		class="join-sheet bg-surface border-border text-text top-auto bottom-0 left-0 flex max-h-[92dvh] w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-t-[28px] rounded-b-none border p-0 shadow-2xl ring-0 data-open:slide-in-from-bottom-full data-closed:slide-out-to-bottom-full data-open:zoom-in-100 data-closed:zoom-out-100 sm:data-open:slide-in-from-bottom-0 sm:data-closed:slide-out-to-bottom-0 sm:data-open:zoom-in-95 sm:data-closed:zoom-out-95 sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:max-w-[520px] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[28px]"
		data-testid="join-sheet"
	>
		<div class="bg-border mx-auto mt-2 h-1 w-10 rounded sm:hidden" aria-hidden="true"></div>
		<div class="flex items-center justify-between gap-2 pt-3 pr-2 pl-5">
			<Dialog.Title class="text-xl font-bold">{t('account.join.title')}</Dialog.Title>
			<Dialog.Close
				class="hover:bg-surface-2 grid min-h-11 min-w-11 place-items-center rounded-full"
				aria-label={t('common.close')}
			>
				<XIcon class="size-5" aria-hidden="true" />
			</Dialog.Close>
		</div>
		<Dialog.Description class="sr-only">{t('account.join.description')}</Dialog.Description>

		{#if showStepper}
			<ol class="flex gap-1.5 px-5 py-3" aria-label={t('account.join.steps')}>
				{#each STEPS as step, n (step)}
					<li
						class="flex min-w-0 flex-1 flex-col gap-1.5 text-[11px] font-semibold {n ===
						index
							? 'text-text'
							: 'text-text-muted'}"
						aria-current={n === index ? 'step' : undefined}
					>
						<span
							class="h-1 rounded-sm transition-colors duration-200 {n <= index
								? 'bg-primary'
								: 'bg-surface-2'}"
						></span>
						<span class="truncate">{n + 1}. {stepLabel(step)}</span>
					</li>
				{/each}
			</ol>
		{/if}

		<div class="grid min-h-0 flex-1 overflow-y-auto px-5 pt-1 pb-4">
			<StateBlock
				state={query.state === 'loading'
					? 'loading'
					: query.state === 'error'
						? 'error'
						: 'ready'}
				onretry={() => void query.retry()}
			>
				{#snippet skeleton()}
					<div class="grid gap-3">
						<SuiSkeleton class="h-6 w-2/3" />
						<SuiSkeleton class="h-14 w-full" />
						<SuiSkeleton class="h-14 w-full" />
					</div>
				{/snippet}
				{#key stage}
					<div
						class="[grid-area:1/1]"
						in:fly={{ y: 8, duration: dur(220) }}
						out:fade={{ duration: dur(120) }}
					>
						{#if stage === 'signin'}
							<h3 class="text-lg font-bold">{t('account.join.signin.title')}</h3>
							<p class="text-text-muted mt-1">{t('account.join.signin.body')}</p>
							<p class="bg-surface-2 text-text-muted mt-4 rounded-2xl p-3 text-sm">
								{t('account.join.signin.note')}
							</p>
							<p class="mt-3 text-sm">
								<a
									class="text-text underline"
									href="https://lichess.org/signup"
									target="_blank"
									rel="noopener noreferrer"
								>
									{t('account.join.signup')}
									<ExternalLinkIcon class="inline size-3.5" aria-hidden="true" />
								</a>
							</p>
						{:else if stage === 'eligibility' && view}
							<h3 class="text-lg font-bold">{t('account.join.check.title')}</h3>
							<p class="text-text-muted mt-1">{t('account.join.check.body')}</p>
							<Checklist items={requirementsOf(view.eligibility)} />
							{#if anyFail(view.eligibility)}
								<p class="bg-surface-2 mt-3 rounded-2xl p-3 text-sm" role="alert">
									{t('account.join.check.failed')}
								</p>
							{:else if !allPass(view.eligibility)}
								<p class="text-text-muted mt-3 text-sm" role="status">
									{t('account.join.check.reading')}
								</p>
							{/if}
						{:else if stage === 'rules' && rules}
							<RulesStep
								version={rules.version}
								effectiveAt={rules.effectiveAt}
								blocks={rules.blocks}
								mode={view?.participation ? 'accept' : 'join'}
								inviteRequired={view?.inviteRequired ?? false}
								{initialInvite}
								onsuccess={joined}
							/>
						{:else if stage === 'rules'}
							<h3 class="text-lg font-bold">{t('account.join.norules.title')}</h3>
							<p class="text-text-muted mt-1">{t('account.join.norules.body')}</p>
						{:else if stage === 'team'}
							{@const state = teamState(view)}
							<h3 class="text-lg font-bold">{t('account.join.team.title')}</h3>
							<p class="text-text-muted mt-1">{t('account.join.team.body')}</p>
							<ul class="mt-2">
								<li
									class="border-border flex min-h-14 items-center gap-3 border-b py-2"
								>
									<span
										class="border-border grid size-[26px] flex-none place-items-center rounded-full border-2"
									>
										<span class="spin" aria-hidden="true"></span>
									</span>
									<b role="status"
										>{t(`account.join.team.${state}` as TranslationKey)}</b
									>
								</li>
							</ul>
							{#if state === 'awaiting_team' && season?.teamUrl}
								<p class="mt-3">
									<a
										class="text-text underline"
										href={season.teamUrl}
										target="_blank"
										rel="noopener noreferrer"
									>
										{t('account.join.team.open')}
										<ExternalLinkIcon
											class="inline size-3.5"
											aria-hidden="true"
										/>
									</a>
								</p>
							{/if}
							<p class="text-text-muted mt-3 text-sm">
								<a
									class="text-text underline"
									href="https://lichess.org/signup"
									target="_blank"
									rel="noopener noreferrer">{t('account.join.signup')}</a
								>
							</p>
						{:else if stage === 'done'}
							<div class="flex items-center gap-3">
								<span
									class="bg-success grid size-8 place-items-center rounded-full text-[#04130c]"
								>
									<CheckIcon class="size-5" strokeWidth={3} aria-hidden="true" />
								</span>
								<h3 class="text-lg font-bold">
									{t('account.join.done.title')}
								</h3>
							</div>
							<p class="text-text-muted mt-2">{t('account.join.done.body')}</p>
						{:else if stage === 'blocked'}
							<h3 class="text-lg font-bold">{t('account.join.blocked.title')}</h3>
							<p class="text-text-muted mt-1">{t('account.join.blocked.body')}</p>
						{:else if stage === 'closed'}
							<h3 class="text-lg font-bold">{t('account.join.closed.title')}</h3>
							<p class="text-text-muted mt-1">{t('account.join.closed.body')}</p>
						{:else if stage === 'no_season'}
							<h3 class="text-lg font-bold">{t('account.join.noseason.title')}</h3>
							<p class="text-text-muted mt-1">{t('account.join.noseason.body')}</p>
						{/if}
					</div>
				{/key}
			</StateBlock>
		</div>

		{#if query.state !== 'loading' && query.state !== 'error' && stage !== 'rules'}
			<div
				class="border-border border-t px-5 pt-3 pb-[calc(12px+env(safe-area-inset-bottom,0px))]"
			>
				{#if stage === 'signin'}
					<LoginLink returnTo={localized('/join')} fullWidth
						>{t('account.join.signin.cta')}</LoginLink
					>
				{:else if stage === 'eligibility' && view}
					<div class="flex gap-2">
						<SuiButton
							size="lg"
							class="min-h-11 flex-1"
							disabled={!allPass(view.eligibility)}
							onclick={() => (checked = true)}
						>
							{allPass(view.eligibility) || anyFail(view.eligibility)
								? t('account.join.continue')
								: t('account.join.check.wait')}
						</SuiButton>
						{#if anyFail(view.eligibility)}
							<SuiButton
								variant="outline"
								size="lg"
								class="min-h-11"
								onclick={() => void recheckNow()}
							>
								{t('account.join.check.again')}
							</SuiButton>
						{/if}
					</div>
				{:else if stage === 'team'}
					<SuiButton size="lg" fullWidth class="min-h-11" disabled
						>{t('account.join.team.waiting')}</SuiButton
					>
				{:else if done}
					<div class="grid gap-2">
						<SuiButton
							size="lg"
							fullWidth
							class="min-h-11"
							href={season?.teamUrl ?? 'https://lichess.org'}
							target="_blank"
							rel="noopener noreferrer"
						>
							{t('account.join.done.cta')}
						</SuiButton>
						<SuiButton
							variant="ghost"
							fullWidth
							class="min-h-11"
							href={localized('/me')}
						>
							{t('account.join.done.account')}
						</SuiButton>
					</div>
				{:else if stage === 'blocked' || stage === 'closed' || stage === 'no_season'}
					<SuiButton
						variant="outline"
						size="lg"
						fullWidth
						class="min-h-11"
						href={localized('/me')}
					>
						{t('account.join.done.account')}
					</SuiButton>
				{/if}
			</div>
		{/if}
	</Dialog.Content>
</Dialog.Root>

<style>
	.spin {
		width: 14px;
		height: 14px;
		border-radius: 50%;
		border: 2px solid var(--primary, currentColor);
		border-top-color: transparent;
		animation: rot 0.8s linear infinite;
	}
	@keyframes rot {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spin {
			animation: none;
		}
	}
</style>
