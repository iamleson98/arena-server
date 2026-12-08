<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { adminErrorMessage } from '#lib/admin/messages.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import StepUpPrompt from '#lib/components/admin/StepUpPrompt.svelte';
	import { translate } from '#lib/i18n/index.js';
	import { DEFAULT_LOCALE, isLocale } from '#lib/i18n/locales.js';

	const requested = $derived(page.url.searchParams.get('lang'));
	const locale = $derived(isLocale(requested) ? requested : DEFAULT_LOCALE);
	const stepUp = $derived(page.error?.code === 'step_up_required');
	const notFound = $derived(page.status === 404);
	let retrying = $state(false);
	async function retry() {
		retrying = true;
		try {
			await invalidateAll();
		} finally {
			retrying = false;
		}
	}
	const message = $derived(
		adminErrorMessage(locale, {
			code: page.error?.code,
			retryAfterSeconds: page.error?.retryAfterSeconds
		})
	);
</script>

<svelte:head>
	<title>{translate(locale, 'admin.auth.error.title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[36rem] px-(--gutter) py-12">
	<h1 class="text-text" lang={locale}>{translate(locale, 'admin.auth.error.title')}</h1>
	<p class="text-text-muted mt-2" lang={locale} role="alert">
		{notFound
			? translate(locale, 'admin.ui.error.notFound')
			: page.error?.code
				? message
				: (page.error?.message ?? message)}
	</p>
	{#if !stepUp}
		<div class="mt-4">
			<SuiButton loading={retrying} onclick={retry} data-testid="error-retry">
				{translate(locale, 'admin.ui.retry')}
			</SuiButton>
		</div>
	{/if}
</section>

{#if stepUp}
	<!-- a read of evidence (or any load) refused for want of a step-up: verify here, then reload it -->
	<StepUpPrompt
		returnTo={page.url.pathname + page.url.search}
		{locale}
		onverified={() => invalidateAll()}
	/>
{/if}
