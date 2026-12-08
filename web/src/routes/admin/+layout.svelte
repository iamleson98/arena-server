<script lang="ts">
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import MenuIcon from '@lucide/svelte/icons/menu';
	import { invalidateAll } from '$app/navigation';
	import { navigating, page } from '$app/state';
	import AdminLangSwitch from '#lib/components/admin/AdminLangSwitch.svelte';
	import AdminNav from '#lib/components/admin/AdminNav.svelte';
	import PageSkeleton from '#lib/components/admin/PageSkeleton.svelte';
	import StepUpChip from '#lib/components/admin/StepUpChip.svelte';
	import StepUpPrompt from '#lib/components/admin/StepUpPrompt.svelte';
	import * as Sheet from '#lib/components/ui/sheet/index.js';
	import ThemeToggle from '#lib/components/ThemeToggle.svelte';
	import { useI18n } from '#lib/i18n/index.js';
	import { localePath } from '#lib/i18n/locales.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	let { data, children } = $props();
	const { t, locale } = useI18n();

	// the step-up and enrolment pages are where a code is typed: no second way in beside them
	const onCodePage = $derived(
		page.route.id === '/admin/verify' || page.route.id === '/admin/enrol'
	);

	let menuOpen = $state(false);
	let verifying = $state(false);

	// A skeleton for a navigation that takes a moment; a fast one never flashes it.
	let slow = $state(false);
	$effect(() => {
		if (!navigating.to) {
			slow = false;
			return;
		}
		const timer = setTimeout(() => (slow = true), 180);
		return () => clearTimeout(timer);
	});
</script>

<svelte:head>
	<meta name="robots" content="noindex" />
</svelte:head>

<div
	class="bg-background text-foreground min-h-dvh md:grid md:grid-cols-[15rem_minmax(0,1fr)]"
	lang={data.lang}
>
	<aside
		class="border-border bg-surface sticky top-0 hidden h-dvh flex-col gap-6 overflow-y-auto border-r p-4 md:flex"
		style="view-transition-name: admin-rail"
	>
		<a
			href={data.lang === 'vi' ? '/admin' : '/admin?lang=en'}
			class="text-text flex items-center gap-2 px-2 font-extrabold tracking-tight"
		>
			<img src="/favicon.svg" alt="" width="28" height="28" class="size-7" />
			<span>{t('admin.shell.title')}</span>
		</a>
		<AdminNav />
	</aside>

	<div class="min-w-0">
		<header
			class="border-border bg-surface/90 sticky top-0 z-30 flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-(--gutter) py-2 backdrop-blur-md"
			style="view-transition-name: admin-header"
		>
			<Sheet.Root bind:open={menuOpen}>
				<button
					type="button"
					class="text-text hover:bg-surface-2 inline-flex size-11 items-center justify-center rounded-full md:hidden"
					aria-label={t('admin.shell.menu')}
					onclick={() => (menuOpen = true)}
					data-testid="admin-menu"
				>
					<MenuIcon class="size-5" aria-hidden="true" />
				</button>
				<Sheet.Content side="bottom" class="max-h-[85dvh] overflow-y-auto p-4 pb-8">
					<Sheet.Header class="p-0">
						<Sheet.Title>{t('admin.shell.title')}</Sheet.Title>
						<Sheet.Description class="sr-only">{t('admin.nav.label')}</Sheet.Description
						>
					</Sheet.Header>
					<AdminNav onnavigate={() => (menuOpen = false)} />
				</Sheet.Content>
			</Sheet.Root>

			<span class="text-text min-w-0 flex-1 truncate text-sm font-semibold md:hidden">
				{t('admin.shell.title')}
			</span>

			<div class="order-last w-full md:order-none md:ml-auto md:w-auto">
				<StepUpChip
					until={data.stepUpUntil}
					serverNow={data.serverNow}
					onverify={onCodePage ? undefined : () => (verifying = true)}
				/>
			</div>
			<div class="ml-auto flex items-center gap-x-1 md:ml-0">
				<span
					class="text-text-muted mr-2 hidden text-sm lg:inline"
					data-testid="admin-user"
				>
					{t('admin.shell.signedInAs', { name: data.admin.username })}
				</span>
				<AdminLangSwitch />
				<ThemeToggle />
				<a
					href={localePath('/', locale)}
					class="text-text-muted hover:text-text inline-flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-full px-2 text-sm font-semibold"
					aria-label={t('admin.shell.backToSite')}
					data-sveltekit-reload
				>
					<ExternalLinkIcon class="size-5 md:size-4" aria-hidden="true" />
					<span class="hidden md:inline">{t('admin.shell.backToSite')}</span>
				</a>
			</div>
		</header>

		<div class="mx-auto max-w-[80rem] px-(--gutter) py-6 pb-16">
			<svelte:boundary>
				{#if slow}
					<PageSkeleton />
				{:else}
					{@render children()}
				{/if}
				{#snippet failed(_error, reset)}
					<div class="grid gap-3" role="alert" data-testid="admin-error">
						<h1 class="text-text">{t('admin.ui.error.title')}</h1>
						<p class="text-text-muted">{t('admin.ui.error.body')}</p>
						<div>
							<SuiButton onclick={reset}>{t('admin.ui.retry')}</SuiButton>
						</div>
					</div>
				{/snippet}
			</svelte:boundary>
		</div>
	</div>
</div>

{#if verifying}
	<StepUpPrompt
		returnTo={typeof location === 'undefined' ? '/admin' : location.pathname + location.search}
		{locale}
		onverified={() => {
			verifying = false;
			return invalidateAll();
		}}
		onclose={() => (verifying = false)}
	/>
{/if}
