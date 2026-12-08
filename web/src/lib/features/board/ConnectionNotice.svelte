<script lang="ts">
	// What the socket is doing, when it is not simply open: connecting, waiting to reconnect (with
	// "retry now"), pushed out by another tab (reconnecting only when the user asks), denied,
	// signed out or refused a ticket.
	import type { ArenaSocket, SocketStatus } from '#lib/arena-client/index.js';
	import LoginLink from '#lib/components/account/LoginLink.svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	let {
		status,
		socket,
		returnTo
	}: { status: SocketStatus; socket: ArenaSocket | null; returnTo: string } = $props();

	const { t } = useI18n();
	let seconds = $state(0);

	$effect(() => {
		if (status.kind !== 'waiting') return;
		const until = performance.now() + status.delayMs;
		const tick = () => (seconds = Math.max(0, Math.ceil((until - performance.now()) / 1000)));
		tick();
		const timer = setInterval(tick, 250);
		return () => clearInterval(timer);
	});
</script>

{#if status.kind === 'connecting'}
	<p class="text-text-muted text-sm" role="status">{t('play.conn.connecting')}</p>
{:else if status.kind === 'waiting'}
	<div class="flex flex-wrap items-center gap-2 text-sm" role="status">
		<span class="text-warn">{t('play.conn.waiting', { s: seconds })}</span>
		<SuiButton variant="ghost" size="sm" onclick={() => socket?.nudge()}>
			{t('play.conn.retryNow')}
		</SuiButton>
	</div>
{:else if status.kind === 'displaced'}
	<Alert role="alert">
		<AlertDescription>
			<p>{t('play.conn.displaced')}</p>
			<div class="mt-3">
				<SuiButton variant="outline" class="min-h-11" onclick={() => socket?.restart()}>
					{t('play.conn.useHere')}
				</SuiButton>
			</div>
		</AlertDescription>
	</Alert>
{:else if status.kind === 'denied'}
	<Alert variant="destructive" role="alert">
		<AlertDescription>{t('play.conn.denied')}</AlertDescription>
	</Alert>
{:else if status.kind === 'refused'}
	<Alert variant="destructive" role="alert">
		<AlertDescription>{t('play.refused')}</AlertDescription>
	</Alert>
{:else if status.kind === 'signed-out'}
	<div class="bg-surface flex flex-col items-start gap-3 rounded-xl p-4">
		<h2 class="font-semibold">{t('play.signin.title')}</h2>
		<p class="text-text-muted text-sm">{t('play.signin.body')}</p>
		<LoginLink {returnTo} />
	</div>
{:else if status.kind === 'stopped'}
	<p class="text-text-muted text-sm" role="status">{t('play.conn.stopped')}</p>
{/if}
