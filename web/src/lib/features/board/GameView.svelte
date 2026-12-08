<script lang="ts">
	// One page for a game: its player (player socket), a signed-in spectator (the same socket) or a
	// guest (the `/watch` socket), live or finished. A finished game that left the server's memory
	// replays from `/pub/v1/games/{id}` (rated games only; a casual one shows its result only).
	import { Chess } from 'chess.js';
	import { untrack } from 'svelte';
	import {
		arenaEndpoints,
		fetchArchivedGame,
		formatControl,
		GameStore,
		initialGameState,
		playUci,
		PubError,
		replay,
		sideToMove,
		splitMoves,
		toPgn,
		type ArchivedGame,
		type ArenaSocket,
		type ClockSnapshot,
		type GameCommand,
		type GameState,
		type Side,
		type SocketStatus
	} from '#lib/arena-client/index.js';
	import ErrorState from '#lib/components/site/ErrorState.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import Board from './Board.svelte';
	import ConnectionNotice from './ConnectionNotice.svelte';
	import { boardLabels, errorText, resultText, signed } from './i18n.ts';
	import { fenAfter } from './logic.ts';
	import MoveList from './MoveList.svelte';
	import PlayerBar from './PlayerBar.svelte';
	import { guestSocket, playerConnection } from './portal.ts';
	import { playSound, setSoundEnabled, soundEnabled } from './sounds.ts';

	let {
		id,
		arenaUrl,
		returnTo,
		ongame
	}: {
		id: string;
		arenaUrl: string;
		/** This page's address, for the sign-in link. */
		returnTo: string;
		/** A new game of this user started (a rematch): the page navigates there. */
		ongame: (id: string) => void;
	} = $props();

	const { t } = useI18n();
	const labels = $derived(boardLabels(t));

	let mode = $state<'player' | 'guest'>('player');
	let socket = $state<ArenaSocket | null>(null);
	let status = $state<SocketStatus>({ kind: 'idle' });
	// svelte-ignore state_referenced_locally
	// replaced whole by the store on every change, never mutated: no deep proxy needed
	let game = $state.raw<GameState>(initialGameState(id));
	let store: GameStore | null = null;
	/** The ply shown; null follows the game. */
	let viewPly = $state<number | null>(null);
	let flipped = $state(false);
	// a stored preference (off on the server render, where there is no storage)
	let sound = $derived(soundEnabled());
	let confirmResign = $state(false);
	let notice = $state<string | null>(null);
	let archive = $state<
		| { kind: 'idle' }
		| { kind: 'loading' }
		| { kind: 'error' }
		| { kind: 'missing' }
		| { kind: 'ready'; game: ArchivedGame }
	>({ kind: 'idle' });
	let pgn = $state<'idle' | 'loading' | 'error'>('idle');

	// One store per (game, socket). A visitor without a session (or refused a ticket) watches
	// through the guest socket instead.
	$effect(() => {
		const gameId = id;
		const base = arenaUrl;
		const asPlayer = mode === 'player';
		const conn = asPlayer ? playerConnection(base) : null;
		const sock = conn ? conn.socket : guestSocket(base);
		const startedBefore = conn?.lobby.state.started ?? null;
		const next = new GameStore(sock, gameId, { colour: conn?.lobby.colourOf(gameId) ?? null });
		untrack(() => {
			socket = sock;
			status = sock.status;
			viewPly = null;
			archive = { kind: 'idle' };
		});
		const guestFallback = (s: SocketStatus) =>
			asPlayer && (s.kind === 'signed-out' || s.kind === 'refused' || s.kind === 'denied');
		const offStatus = sock.on((event) => {
			if (event.type !== 'status') return;
			status = event.status;
			if (guestFallback(event.status)) mode = 'guest';
		});
		const offState = next.subscribe((state) => (game = state));
		const offEffects = next.onEffect((effect) => {
			if (effect.type === 'moved') {
				playSound(effect.check ? 'check' : effect.capture ? 'capture' : 'move');
			} else if (effect.type === 'ended') {
				playSound('notify');
			}
		});
		const offLobby = conn?.lobby.subscribe((lobby) => {
			if (lobby.started && lobby.started !== startedBefore && lobby.started.g !== gameId) {
				ongame(lobby.started.g);
			}
		});
		store = next;
		next.start();
		if (guestFallback(sock.status)) untrack(() => (mode = 'guest'));
		return () => {
			offLobby?.();
			offEffects();
			offState();
			offStatus();
			next.destroy();
			store = null;
		};
	});

	const endpoints = $derived(arenaEndpoints(arenaUrl));

	// A finished game this page has no moves for (it left memory): replay it from the archive.
	const needsArchive = $derived(
		game.phase === 'gone' || (game.phase === 'ended' && game.moves.length === 0)
	);
	async function loadArchive(): Promise<void> {
		archive = { kind: 'loading' };
		try {
			archive = { kind: 'ready', game: await fetchArchivedGame(endpoints, id) };
		} catch (error) {
			archive = {
				kind: error instanceof PubError && error.status === 404 ? 'missing' : 'error'
			};
		}
	}
	$effect(() => {
		if (needsArchive && untrack(() => archive.kind === 'idle')) void loadArchive();
	});

	const archived = $derived(archive.kind === 'ready' ? archive.game : null);
	const archivedReplay = $derived(archived ? replay(splitMoves(archived.moves)) : null);
	const sans = $derived(archivedReplay ? archivedReplay.sans : game.sans);
	const fens = $derived(archivedReplay ? archivedReplay.fens : game.fens);
	const moves = $derived(
		archived ? splitMoves(archived.moves).slice(0, sans.length) : game.moves
	);
	const plies = $derived(sans.length);
	const shownPly = $derived(viewPly === null ? plies : Math.min(viewPly, plies));
	const following = $derived(viewPly === null || viewPly >= plies);
	const playing = $derived(
		game.phase === 'live' && game.me !== null && !game.displaced && status.kind === 'open'
	);
	const boardFen = $derived(
		following && game.pending ? fenAfter(fens[plies]!, game.pending) : fens[shownPly]!
	);
	const lastMove = $derived(
		following && game.pending
			? game.pending
			: shownPly > 0
				? (moves[shownPly - 1] ?? null)
				: null
	);
	const orientation = $derived<Side>((game.me === 'b') !== flipped ? 'b' : 'w');
	const top = $derived<Side>(orientation === 'w' ? 'b' : 'w');
	const bottom = $derived<Side>(orientation);
	const opponent = $derived<Side | null>(game.me === null ? null : game.me === 'w' ? 'b' : 'w');

	/** Clocks after a ply of the archive: `clk[i]` is the mover's clock after ply i. */
	function archiveClock(game: ArchivedGame, ply: number): ClockSnapshot {
		const clock: ClockSnapshot = { w: game.init, b: game.init, run: null, ts: null };
		for (let i = 0; i < ply && i < game.clk.length; i++) {
			clock[i % 2 === 0 ? 'w' : 'b'] = game.clk[i]!;
		}
		return clock;
	}
	const clock = $derived(archived ? archiveClock(archived, shownPly) : game.clock);

	const players = $derived(
		archived
			? {
					w: { name: archived.wn ?? null, rating: archived.rating.w?.before ?? null },
					b: { name: archived.bn ?? null, rating: archived.rating.b?.before ?? null }
				}
			: game.players
				? {
						w: { name: game.players.w.name, rating: game.players.w.rating },
						b: { name: game.players.b.name, rating: game.players.b.rating }
					}
				: { w: { name: null, rating: null }, b: { name: null, rating: null } }
	);
	const result = $derived(
		archived ? { st: archived.st, res: archived.res } : (game.result ?? null)
	);
	const rated = $derived(archived ? archived.rated : game.rated);
	const control = $derived(archived ? { init: archived.init, inc: archived.inc } : game.control);

	// Draw claims the server would accept: threefold repetition or fifty moves (PROTOCOL §4).
	const claimable = $derived.by(() => {
		if (!playing) return false;
		const chess = new Chess();
		for (const uci of game.moves) if (playUci(chess, uci) === null) return false;
		return chess.isThreefoldRepetition() || chess.isDrawByFiftyMoves();
	});

	let claimLeft = $state<number | null>(null);
	$effect(() => {
		const claim = game.claim;
		const sock = socket;
		if (
			!claim ||
			!sock ||
			!playing ||
			opponent === null ||
			game.players?.[opponent].on !== false
		) {
			claimLeft = null;
			return;
		}
		const tick = () =>
			(claimLeft = Math.max(
				0,
				Math.ceil(claim.secs - (sock.clock.mono() - claim.at) / 1000)
			));
		tick();
		const timer = setInterval(tick, 500);
		return () => clearInterval(timer);
	});

	let opponentOut = $state(false);
	$effect(() => {
		const snapshot = game.clock;
		const side = opponent;
		const sock = socket;
		opponentOut = false;
		if (!playing || !snapshot || side === null || snapshot.run !== side || !sock) return;
		const check = () => {
			const now = sock.clock.now();
			opponentOut =
				now !== null &&
				snapshot.ts !== null &&
				snapshot[side] * 10 - (now - snapshot.ts) <= 0;
		};
		check();
		const timer = setInterval(check, 250);
		return () => clearInterval(timer);
	});

	// A refusal shows for a few seconds.
	$effect(() => {
		const error = game.error;
		if (!error) return;
		untrack(() => (notice = errorText(t, error.code)));
		const timer = setTimeout(() => (notice = null), 5000);
		return () => clearTimeout(timer);
	});

	function onmove(uci: string): void {
		if (!store?.move(uci)) return;
		viewPly = null;
	}

	function send(command: GameCommand): void {
		confirmResign = false;
		store?.command(command);
	}

	function resign(): void {
		if (confirmResign) send('resign');
		else confirmResign = true;
	}

	function toggleSound(): void {
		sound = !sound;
		setSoundEnabled(sound);
	}

	function go(ply: number): void {
		viewPly = ply >= plies ? null : Math.max(0, ply);
	}

	function onkeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest('input, textarea, select, [role="grid"], [role="dialog"]')) return;
		const to = {
			ArrowLeft: shownPly - 1,
			ArrowRight: shownPly + 1,
			Home: 0,
			End: plies
		}[event.key];
		if (to === undefined) return;
		event.preventDefault();
		go(to);
	}

	async function downloadPgn(): Promise<void> {
		pgn = 'loading';
		try {
			const source = archived ?? (await fetchArchivedGame(endpoints, id));
			const blob = new Blob([toPgn(source, location.origin)], {
				type: 'application/x-chess-pgn'
			});
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = `${id}.pgn`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			pgn = 'idle';
		} catch {
			pgn = 'error';
		}
	}

	const turnText = $derived(
		playing && following
			? sideToMove(plies) === game.me
				? t('play.game.yourTurn')
				: t('play.game.theirTurn')
			: null
	);
	const ratingLine = $derived.by(() => {
		const r = game.rating;
		if (r?.st === 'failed') return t('play.rating.failed');
		if (r?.st === 'applied' && r.w && r.b) {
			const mine = game.me ? r[game.me] : undefined;
			if (mine) {
				return t('play.rating.change', {
					before: Math.round(mine.before),
					after: Math.round(mine.after),
					delta: signed(mine.delta)
				});
			}
			return t('play.rating.players', {
				white: players.w.name ?? t('play.colour.w'),
				wdelta: signed(r.w.delta),
				black: players.b.name ?? t('play.colour.b'),
				bdelta: signed(r.b.delta)
			});
		}
		if (archived?.rating.state === 'applied' && archived.rating.w && archived.rating.b) {
			return t('play.rating.players', {
				white: players.w.name ?? t('play.colour.w'),
				wdelta: signed(archived.rating.w.delta),
				black: players.b.name ?? t('play.colour.b'),
				bdelta: signed(archived.rating.b.delta)
			});
		}
		if (game.phase === 'ended' && game.rated && game.me && !game.result?.archived) {
			return t('play.rating.pending');
		}
		return null;
	});
	const rematchLine = $derived.by(() => {
		const r = game.rematch;
		if (!r || game.me === null) return null;
		if (r.on) return r.by === game.me ? t('play.rematch.sent') : t('play.rematch.offered');
		return r.why ? t(`play.rematch.${r.why}`) : null;
	});
	const loading = $derived(
		(game.phase === 'connecting' && status.kind !== 'signed-out') ||
			(needsArchive && archive.kind === 'loading')
	);
</script>

<svelte:window {onkeydown} />

<div class="grid gap-4 md:grid-cols-[minmax(0,34rem)_minmax(16rem,1fr)] md:items-start">
	<div class="flex flex-col gap-2">
		{#if loading}
			<div
				role="status"
				aria-busy="true"
				aria-label={t('site.loading')}
				class="flex flex-col gap-2"
			>
				<SuiSkeleton class="h-12 w-full rounded-lg" />
				<SuiSkeleton class="aspect-square w-full rounded-md" />
				<SuiSkeleton class="h-12 w-full rounded-lg" />
			</div>
		{:else}
			<PlayerBar
				side={top}
				name={players[top].name}
				rating={players[top].rating}
				online={archived || game.phase !== 'live' ? undefined : game.players?.[top].on}
				{clock}
				serverClock={socket?.clock ?? null}
				active={game.phase === 'live' && sideToMove(plies) === top}
			/>
			<Board
				fen={boardFen}
				{orientation}
				{lastMove}
				movable={playing && following ? game.me : null}
				{labels}
				{onmove}
			/>
			<PlayerBar
				side={bottom}
				name={players[bottom].name}
				rating={players[bottom].rating}
				online={archived || game.phase !== 'live' ? undefined : game.players?.[bottom].on}
				{clock}
				serverClock={socket?.clock ?? null}
				active={game.phase === 'live' && sideToMove(plies) === bottom}
			/>
		{/if}
		<div class="flex flex-wrap items-center gap-1">
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.first')}
				onclick={() => go(0)}>⏮</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.prev')}
				onclick={() => go(shownPly - 1)}>◀</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.next')}
				onclick={() => go(shownPly + 1)}>▶</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.game.last')}
				onclick={() => go(plies)}>⏭</SuiButton
			>
			<SuiButton
				variant="ghost"
				size="sm"
				aria-label={t('play.flip')}
				aria-pressed={flipped}
				onclick={() => (flipped = !flipped)}>⇅</SuiButton
			>
			<SuiButton variant="ghost" size="sm" aria-pressed={sound} onclick={toggleSound}
				>{sound ? t('play.sound.off') : t('play.sound.on')}</SuiButton
			>
		</div>
	</div>

	<div class="flex flex-col gap-4">
		<ConnectionNotice {status} {socket} {returnTo} />

		<div class="flex flex-wrap items-center gap-2 text-sm">
			{#if control}
				<Badge variant="secondary">{formatControl(control.init, control.inc)}</Badge>
			{/if}
			{#if rated !== null}
				<Badge variant="outline">{t(rated ? 'play.game.rated' : 'play.game.casual')}</Badge>
			{/if}
			{#if game.spec !== null && game.phase === 'live'}
				<span class="text-text-muted">{t('play.game.spectators', { n: game.spec })}</span>
			{/if}
		</div>

		{#if game.phase === 'gone' && archive.kind !== 'ready'}
			{#if archive.kind === 'error'}
				<ErrorState message={t('play.game.loadError')} onretry={loadArchive} />
			{:else if archive.kind === 'missing'}
				<p role="status">{t('play.game.gone')}</p>
			{/if}
		{:else if game.phase === 'private'}
			<p role="status">{t('play.game.private')}</p>
		{/if}

		{#if result}
			<p
				class="bg-surface-2 rounded-lg p-3 text-center text-lg font-semibold"
				aria-live="polite"
			>
				{resultText(t, result.res, result.st)}
			</p>
		{:else if turnText}
			<p class="font-semibold" aria-live="polite">{turnText}</p>
		{:else if game.phase === 'live' && game.me === null}
			<p class="text-text-muted text-sm">
				{t(game.displaced ? 'play.game.displaced' : 'play.game.watching')}
			</p>
		{/if}

		{#if ratingLine}
			<p class="text-sm" aria-live="polite">{ratingLine}</p>
		{/if}

		{#if playing}
			{#if game.offers[opponent ?? 'w']}
				<div class="flex flex-wrap items-center gap-2">
					<span>{t('play.offer.received')}</span>
					<SuiButton size="sm" onclick={() => send('draw-accept')}>
						{t('play.action.acceptDraw')}
					</SuiButton>
					<SuiButton variant="outline" size="sm" onclick={() => send('draw-decline')}>
						{t('play.action.declineDraw')}
					</SuiButton>
				</div>
			{:else if game.offers[game.me ?? 'w']}
				<p class="text-text-muted text-sm">{t('play.offer.sent')}</p>
			{/if}
			{#if claimLeft !== null}
				<p class="text-sm" role="status">
					{claimLeft > 0 ? t('play.claim.wait', { s: claimLeft }) : t('play.claim.now')}
				</p>
			{/if}
			<div class="flex flex-wrap gap-2">
				{#if plies < 2}
					<SuiButton variant="outline" onclick={() => send('abort')}>
						{t('play.action.abort')}
					</SuiButton>
				{:else}
					<SuiButton variant={confirmResign ? 'destructive' : 'outline'} onclick={resign}>
						{t(confirmResign ? 'play.action.resignConfirm' : 'play.action.resign')}
					</SuiButton>
					{#if !game.offers[game.me ?? 'w'] && !game.offers[opponent ?? 'w']}
						<SuiButton variant="outline" onclick={() => send('draw-offer')}>
							{t('play.action.offerDraw')}
						</SuiButton>
					{/if}
				{/if}
				{#if claimable}
					<SuiButton variant="outline" onclick={() => send('claim-draw')}>
						{t('play.action.claimDraw')}
					</SuiButton>
				{/if}
				{#if opponentOut}
					<SuiButton onclick={() => send('flag')}>{t('play.action.flag')}</SuiButton>
				{/if}
				{#if claimLeft === 0}
					<SuiButton onclick={() => send('claim-abandon')}>
						{t('play.action.claimAbandon')}
					</SuiButton>
				{/if}
			</div>
		{/if}

		{#if game.phase === 'ended' && game.me !== null && mode === 'player'}
			{#if rematchLine}
				<p class="text-sm" aria-live="polite">{rematchLine}</p>
			{/if}
			<div class="flex flex-wrap gap-2">
				{#if game.rematch?.on && game.rematch.by !== game.me}
					<SuiButton onclick={() => send('rematch-accept')}>
						{t('play.action.acceptRematch')}
					</SuiButton>
					<SuiButton variant="outline" onclick={() => send('rematch-decline')}>
						{t('play.action.declineRematch')}
					</SuiButton>
				{:else if game.rematch?.on}
					<SuiButton variant="outline" onclick={() => send('rematch-decline')}>
						{t('play.action.cancelRematch')}
					</SuiButton>
				{:else}
					<SuiButton onclick={() => send('rematch-offer')}
						>{t('play.action.rematch')}</SuiButton
					>
				{/if}
			</div>
		{/if}

		{#if (result && rated) || archived}
			<div class="flex flex-wrap items-center gap-2">
				<SuiButton variant="outline" loading={pgn === 'loading'} onclick={downloadPgn}>
					{t('play.game.pgn')}
				</SuiButton>
				{#if pgn === 'error'}
					<span class="text-danger text-sm" role="alert">{t('play.game.loadError')}</span>
				{/if}
			</div>
		{/if}

		{#if notice}
			<p class="text-warn text-sm" role="status">{notice}</p>
		{/if}

		{#if !following}
			<SuiButton variant="ghost" size="sm" onclick={() => go(plies)}
				>{t('play.game.live')}</SuiButton
			>
		{/if}

		<MoveList {sans} current={shownPly} onselect={go} />
	</div>
</div>
