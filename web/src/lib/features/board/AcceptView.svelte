<script lang="ts">
	// /c#<token>: take a friend's challenge link. Accepting is a click (a link preview must not
	// start a game); `start` then opens the game.
	import type { ArenaSocket, LobbyState, SocketStatus } from '#lib/arena-client/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import ConnectionNotice from './ConnectionNotice.svelte';
	import { errorText } from './i18n.ts';
	import { playerConnection } from './portal.ts';

	let {
		arenaUrl,
		token,
		returnTo,
		ongame
	}: {
		arenaUrl: string;
		/** 32 lowercase hex digits from the address fragment; null when missing or malformed. */
		token: string | null;
		returnTo: string;
		ongame: (id: string) => void;
	} = $props();

	const { t } = useI18n();
	let socket = $state<ArenaSocket | null>(null);
	let status = $state<SocketStatus>({ kind: 'idle' });
	let lobby = $state<LobbyState | null>(null);
	let accept = $state<((token: string) => boolean) | null>(null);

	$effect(() => {
		const conn = playerConnection(arenaUrl);
		const startedBefore = conn.lobby.state.started;
		socket = conn.socket;
		status = conn.socket.status;
		accept = (value) => conn.lobby.accept(value);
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
</script>

<div class="bg-surface flex flex-col items-start gap-4 rounded-xl p-5">
	<h1 class="text-2xl font-semibold">{t('play.accept.title')}</h1>
	{#if token === null}
		<p role="alert">{t('play.accept.missing')}</p>
	{:else}
		<p class="text-text-muted">{t('play.accept.body')}</p>
		<ConnectionNotice {status} {socket} {returnTo} />
		{#if status.kind === 'open'}
			<SuiButton
				size="lg"
				class="min-h-11"
				loading={lobby?.asking === 'accept'}
				onclick={() => accept?.(token)}
			>
				{t(lobby?.asking === 'accept' ? 'play.accept.accepting' : 'play.accept.action')}
			</SuiButton>
		{/if}
		{#if lobby?.error}
			<p class="text-danger" role="alert">{errorText(t, lobby.error.code)}</p>
		{/if}
	{/if}
</div>
