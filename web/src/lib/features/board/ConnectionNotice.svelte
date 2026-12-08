<script lang="ts">
	// What the socket is doing, when it is not simply open: connecting, waiting to reconnect (with
	// "retry now"), pushed out by another tab (reconnecting only when the user asks), denied,
	// signed out or refused a ticket.
	import type { ArenaSocket, SocketStatus, TicketRefusal } from '#lib/arena-client/index.js';
	import LoginLink from '#lib/components/account/LoginLink.svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	let {
		status,
		socket,
		returnTo
	}: { status: SocketStatus; socket: ArenaSocket | null; returnTo: string } = $props();

	const { t, localized } = useI18n();
	const refusalKey = (refusal: TicketRefusal | null): TranslationKey =>
		refusal === null ? 'play.refused' : `play.refused.${refusal}`;
	/** Where the player fixes a refusal: the rules to accept, or the account page. */
	const refusalFix = (refusal: TicketRefusal | null): { href: string; label: string } | null => {
		if (refusal === 'rules_not_accepted') {
			const href = `${localized('/play/rules')}?${new URLSearchParams({ returnTo })}`;
			return { href, label: t('play.refused.rulesLink') };
		}
		if (refusal === 'guardian_pending' || refusal === 'email_unverified') {
			return { href: localized('/me'), label: t('play.refused.accountLink') };
		}
		return null;
	};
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
	{@const fix = refusalFix(status.refusal)}
	<Alert variant="destructive" role="alert">
		<AlertDescription>
			<p>{t(refusalKey(status.refusal))}</p>
			{#if fix}
				<div class="mt-3">
					<SuiButton variant="outline" class="min-h-11" href={fix.href}
						>{fix.label}</SuiButton
					>
				</div>
			{/if}
		</AlertDescription>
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
