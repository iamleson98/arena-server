<script lang="ts">
	// /play: quick-pairing tiles (the contest control highlighted), the rated switch, the seek
	// state, a friend challenge link (the token only in the fragment) and the way back to a live game.
	import {
		type ArenaSocket,
		type ColourPref,
		type LobbyState,
		type SocketStatus,
		type TimeControl
	} from '#lib/arena-client/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import { SuiSwitch } from '#lib/sui/switch/index.js';
	import ConnectionNotice from './ConnectionNotice.svelte';
	import { errorText, perfOf } from './i18n.ts';
	import { playerConnection } from './portal.ts';

	let {
		arenaUrl,
		returnTo,
		ongame
	}: { arenaUrl: string; returnTo: string; ongame: (id: string) => void } = $props();

	const { t, locale, localized } = useI18n();

	/** The usual controls; 5+3 is the contest control (PLATFORM-PLAN decision 7). */
	const CONTROLS: TimeControl[] = [
		{ t: 60, i: 0 },
		{ t: 120, i: 1 },
		{ t: 180, i: 0 },
		{ t: 180, i: 2 },
		{ t: 300, i: 0 },
		{ t: 300, i: 3 },
		{ t: 600, i: 0 },
		{ t: 600, i: 5 },
		{ t: 900, i: 10 }
	];
	const CONTEST: TimeControl = { t: 300, i: 3 };
	const isContest = (c: TimeControl) => c.t === CONTEST.t && c.i === CONTEST.i;
	const label = (c: TimeControl) => `${c.t / 60}+${c.i}`;
	const key = (c: TimeControl) => `${c.t}+${c.i}`;

	let socket = $state<ArenaSocket | null>(null);
	let status = $state<SocketStatus>({ kind: 'idle' });
	let lobby = $state<LobbyState | null>(null);
	let actions = $state<ReturnType<typeof playerConnection>['lobby'] | null>(null);
	let rated = $state(true);
	let friendControl = $state(key(CONTEST));
	let friendColour = $state<ColourPref>('r');
	let copied = $state(false);
	/** This site's origin, for the challenge link (set in the browser). */
	let origin = $state('');

	$effect(() => {
		origin = location.origin;
		const conn = playerConnection(arenaUrl);
		const startedBefore = conn.lobby.state.started;
		socket = conn.socket;
		actions = conn.lobby;
		status = conn.socket.status;
		const offStatus = conn.socket.on((event) => {
			if (event.type === 'status') status = event.status;
		});
		const offLobby = conn.lobby.subscribe((state) => {
			lobby = state;
			if (state.started && state.started !== startedBefore) ongame(state.started.g);
		});
		conn.socket.start();
		return () => {
			offLobby();
			offStatus();
		};
	});

	const open = $derived(status.kind === 'open');
	const seeking = $derived(lobby?.seeking ?? null);
	const challengeLink = $derived(
		lobby?.challenge ? `${origin}${localized('/c')}#${lobby.challenge.token}` : null
	);
	const expires = $derived(
		lobby?.challenge
			? new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(
					lobby.challenge.exp
				)
			: null
	);

	function createChallenge(): void {
		const control = CONTROLS.find((c) => key(c) === friendControl) ?? CONTEST;
		copied = false;
		actions?.challenge(control, rated, friendColour);
	}

	async function copyLink(): Promise<void> {
		if (!challengeLink) return;
		try {
			await navigator.clipboard.writeText(challengeLink);
			copied = true;
		} catch {
			copied = false;
		}
	}

	async function shareLink(): Promise<void> {
		if (!challengeLink) return;
		try {
			await navigator.share({ title: t('play.accept.title'), url: challengeLink });
		} catch {
			// the user closed the share sheet
		}
	}
	const canShare = $derived(typeof navigator !== 'undefined' && 'share' in navigator);
</script>

<div class="flex flex-col gap-6">
	<ConnectionNotice {status} {socket} {returnTo} />

	{#if lobby?.liveGame}
		<div class="bg-surface flex flex-wrap items-center gap-3 rounded-xl p-4">
			<p class="font-semibold">{t('play.resume.title')}</p>
			<SuiButton href={localized(`/game/${lobby.liveGame}`)} class="min-h-11">
				{t('play.resume.action')}
			</SuiButton>
		</div>
	{/if}

	<section aria-labelledby="quick-title" class="flex flex-col gap-3">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<h2 id="quick-title" class="text-xl font-semibold">{t('play.quick.title')}</h2>
			<SuiSwitch
				label={t('play.quick.rated')}
				bind:checked={rated}
				disabled={seeking !== null}
			/>
		</div>

		{#if !open && status.kind !== 'signed-out' && status.kind !== 'refused' && status.kind !== 'denied'}
			<div class="grid grid-cols-3 gap-2" role="status" aria-label={t('site.loading')}>
				{#each CONTROLS as c (key(c))}
					<SuiSkeleton class="h-20 w-full rounded-xl" />
				{/each}
			</div>
		{:else if seeking}
			<div
				class="bg-surface flex flex-col items-center gap-3 rounded-xl p-6 text-center"
				role="status"
			>
				<span class="seek-spinner" aria-hidden="true"></span>
				<p class="text-lg font-semibold">
					{t('play.quick.seeking', { control: label(seeking) })}
				</p>
				<p class="text-text-muted text-sm">
					{t(seeking.rated ? 'play.quick.seekingRated' : 'play.quick.seekingCasual')}
				</p>
				<SuiButton variant="outline" class="min-h-11" onclick={() => actions?.cancelSeek()}>
					{t('play.quick.cancel')}
				</SuiButton>
			</div>
		{:else}
			<div class="grid grid-cols-3 gap-2">
				{#each CONTROLS as c (key(c))}
					<button
						type="button"
						class="tile bg-surface hover:bg-surface-2 flex min-h-20 flex-col items-center justify-center gap-0.5 rounded-xl p-2 focus-visible:outline-2 focus-visible:outline-(--ring) disabled:opacity-50"
						class:contest={isContest(c)}
						disabled={!open}
						aria-label={t('play.quick.pick', { control: label(c) })}
						onclick={() => actions?.seek(c, rated)}
					>
						<span class="text-xl font-semibold tabular-nums">{label(c)}</span>
						<span class="text-text-muted text-xs">{t(perfOf(c.t, c.i))}</span>
						{#if isContest(c)}
							<span class="contest-tag text-xs font-semibold"
								>{t('play.quick.contest')}</span
							>
						{/if}
					</button>
				{/each}
			</div>
			<p class="text-text-muted text-sm">{t('play.quick.contestHint')}</p>
		{/if}
		{#if lobby?.seekExpired}
			<p class="text-warn text-sm" role="status">{t('play.quick.expired')}</p>
		{/if}
		{#if lobby?.error}
			<p class="text-danger text-sm" role="alert">{errorText(t, lobby.error.code)}</p>
		{/if}
	</section>

	<section aria-labelledby="friend-title" class="bg-surface flex flex-col gap-3 rounded-xl p-4">
		<h2 id="friend-title" class="text-xl font-semibold">{t('play.friend.title')}</h2>
		<p class="text-text-muted text-sm">{t('play.friend.body')}</p>
		<fieldset class="flex flex-col gap-2">
			<legend class="mb-1 text-sm font-semibold">{t('play.friend.control')}</legend>
			<div class="flex flex-wrap gap-2">
				{#each CONTROLS as c (key(c))}
					<label class="chip">
						<input
							type="radio"
							name="friend-control"
							value={key(c)}
							bind:group={friendControl}
						/>
						<span>{label(c)}</span>
					</label>
				{/each}
			</div>
		</fieldset>
		<fieldset class="flex flex-col gap-2">
			<legend class="mb-1 text-sm font-semibold">{t('play.friend.colour')}</legend>
			<div class="flex flex-wrap gap-2">
				{#each ['w', 'r', 'b'] as const as col (col)}
					<label class="chip">
						<input
							type="radio"
							name="friend-colour"
							value={col}
							bind:group={friendColour}
						/>
						<span>{t(`play.colour.${col}`)}</span>
					</label>
				{/each}
			</div>
		</fieldset>
		<div>
			<SuiButton
				class="min-h-11"
				disabled={!open}
				loading={lobby?.asking === 'challenge'}
				onclick={createChallenge}
			>
				{t(lobby?.asking === 'challenge' ? 'play.friend.creating' : 'play.friend.create')}
			</SuiButton>
		</div>
		{#if challengeLink}
			<div class="bg-surface-2 flex flex-col gap-2 rounded-lg p-3" aria-live="polite">
				<p class="font-semibold">{t('play.friend.ready')}</p>
				<input
					class="bg-surface w-full rounded-md px-2 py-2 font-mono text-sm"
					readonly
					value={challengeLink}
					aria-label={t('play.friend.ready')}
					onfocus={(event) => event.currentTarget.select()}
				/>
				<p class="text-text-muted text-sm">
					{t('play.friend.expires', { time: expires ?? '' })}
				</p>
				<div class="flex flex-wrap gap-2">
					<SuiButton variant="outline" class="min-h-11" onclick={copyLink}>
						{t(copied ? 'play.friend.copied' : 'play.friend.copy')}
					</SuiButton>
					{#if canShare}
						<SuiButton variant="outline" class="min-h-11" onclick={shareLink}>
							{t('play.friend.share')}
						</SuiButton>
					{/if}
				</div>
				<p class="text-text-muted text-sm">{t('play.friend.waiting')}</p>
			</div>
		{/if}
	</section>
</div>

<style>
	.tile.contest {
		outline: 2px solid var(--accent-text);
		outline-offset: -2px;
	}
	.contest-tag {
		color: var(--accent-text);
	}
	.chip {
		position: relative;
		display: inline-flex;
	}
	.chip input {
		position: absolute;
		opacity: 0;
		inset: 0;
		cursor: pointer;
	}
	.chip span {
		display: inline-flex;
		align-items: center;
		min-height: 2.75rem;
		padding: 0 0.875rem;
		border-radius: 999px;
		border: 1px solid var(--border);
		font-variant-numeric: tabular-nums;
	}
	.chip input:checked + span {
		background: var(--primary);
		color: var(--primary-contrast);
		border-color: var(--primary);
	}
	.chip input:focus-visible + span {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}
	.seek-spinner {
		width: 2.5rem;
		height: 2.5rem;
		border-radius: 50%;
		border: 3px solid var(--border);
		border-top-color: var(--primary);
		animation: spin 1s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.seek-spinner {
			animation: none;
		}
	}
</style>
