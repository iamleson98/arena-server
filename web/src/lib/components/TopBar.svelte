<script lang="ts">
	import { page } from '$app/state';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { splitLocalePath } from '#lib/i18n/locales.js';
	import PlayerAvatar from './site/PlayerAvatar.svelte';
	import SeasonChip from './site/SeasonChip.svelte';
	import LanguageSwitch from './LanguageSwitch.svelte';
	import { isActive, NAV_ITEMS } from './nav.ts';
	import ThemeToggle from './ThemeToggle.svelte';

	const { t, localized } = useI18n();
	const me = useMe();
	const current = $derived(splitLocalePath(page.url.pathname).path);
	const banner = $derived(page.data.shell.banner);
</script>

<header
	class="s-topbar border-border sticky top-0 z-40 border-b backdrop-blur-xl"
	style="background: var(--glass); padding-top: env(safe-area-inset-top)"
>
	<div class="mx-auto flex h-14 max-w-[70rem] items-center gap-3 px-(--gutter)">
		<a
			href={localized('/')}
			class="text-text flex flex-none items-center gap-2 font-extrabold tracking-tight whitespace-nowrap"
		>
			<img src="/favicon.svg" alt="" width="28" height="28" class="size-7" />
			<span class="hidden lg:inline">{t('app.name')}</span>
		</a>

		<nav
			class="ml-2 hidden items-center gap-0.5 md:flex lg:ml-6 lg:gap-1"
			aria-label={t('nav.main')}
		>
			{#each NAV_ITEMS.filter((item) => item.bar) as item (item.path)}
				{@const active = isActive(item.path, current)}
				<a
					href={localized(item.path)}
					class="hover:text-text rounded-full px-2 py-2 text-sm font-medium whitespace-nowrap lg:px-3 transition-colors {active
						? 'text-text bg-surface-2'
						: 'text-text-muted'}"
					aria-current={active ? 'page' : undefined}
				>
					{t(item.label)}
				</a>
			{/each}
		</nav>

		<div class="ml-auto flex items-center gap-1">
			<SeasonChip {banner} />
			<LanguageSwitch />
			<ThemeToggle />
			{#if me.user}
				<a
					href={localized('/me')}
					class="inline-flex size-11 items-center justify-center rounded-full"
					aria-label={t('site.account', { name: me.user.displayName })}
				>
					<span aria-hidden="true">
						<PlayerAvatar name={me.user.displayName} size={36} />
					</span>
				</a>
			{:else}
				<SuiButton href={localized('/signin')} size="sm" class="min-h-11"
					>{t('topbar.signIn')}</SuiButton
				>
			{/if}
		</div>
	</div>
</header>
