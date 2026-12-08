<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import { saveInvite } from '#lib/features/join/invite.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { isInviteCodeShape } from '#lib/schemas/account.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	// An invitation link. The code is a secret in the address: this page never sends it anywhere
	// (no referrer, no data load, no analytics); it checks the shape, keeps it in this tab's session
	// storage and replaces the address with `/join`, so history and the next request do not hold it.
	const { t, localized } = useI18n();
	const code = $derived(page.params.code ?? '');
	const valid = $derived(isInviteCodeShape(code));

	onMount(() => {
		if (valid && saveInvite(code)) void goto(localized('/join'), { replaceState: true });
	});
</script>

<svelte:head>
	<title>{t('account.join.title')} · {t('app.name')}</title>
	<meta name="robots" content="noindex, nofollow" />
	<meta name="referrer" content="no-referrer" />
</svelte:head>

<section class="mx-auto max-w-[40rem] px-(--gutter) py-10">
	<h1 class="text-text">{t('account.invite.title')}</h1>
	{#if valid}
		<p class="text-text-muted mt-3" role="status">{t('account.invite.opening')}</p>
		<noscript><p class="text-text-muted mt-3">{t('account.invite.noscript')}</p></noscript>
	{:else}
		<p class="text-text-muted mt-3" role="alert">{t('account.invite.invalid')}</p>
		<div class="mt-4">
			<SuiButton href={localized('/join')} class="min-h-11"
				>{t('account.invite.plain')}</SuiButton
			>
		</div>
	{/if}
</section>
