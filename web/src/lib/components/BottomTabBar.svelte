<script lang="ts">
	import { page } from '$app/state';
	import ChartBarIcon from '@lucide/svelte/icons/chart-bar';
	import EyeIcon from '@lucide/svelte/icons/eye';
	import HouseIcon from '@lucide/svelte/icons/house';
	import SwordsIcon from '@lucide/svelte/icons/swords';
	import UserIcon from '@lucide/svelte/icons/user';
	import { useI18n } from '#lib/i18n/index.js';
	import { splitLocalePath } from '#lib/i18n/locales.js';
	import { isActive, NAV_ITEMS } from './nav.ts';

	const { t, localized } = useI18n();
	const current = $derived(splitLocalePath(page.url.pathname).path);
	const icons = {
		'/': HouseIcon,
		'/standings': ChartBarIcon,
		'/play': SwordsIcon,
		'/watch': EyeIcon,
		'/me': UserIcon
	};
	const tabs = NAV_ITEMS.filter((item) => item.tab);
</script>

<nav
	class="s-tabbar border-border fixed inset-x-0 bottom-0 z-40 border-t md:hidden"
	style="background: color-mix(in srgb, var(--bg) 94%, transparent); padding-bottom: env(safe-area-inset-bottom)"
	aria-label={t('nav.tabs')}
>
	<ul class="mx-auto grid max-w-lg grid-cols-5">
		{#each tabs as item (item.path)}
			{@const Icon = icons[item.path as keyof typeof icons]}
			{@const active = isActive(item.path, current)}
			<li>
				<a
					href={localized(item.path)}
					class="s-tab flex min-h-16 flex-col items-center justify-center gap-1 text-xs font-semibold {active
						? 'text-primary'
						: 'text-text-muted'}"
					aria-current={active ? 'page' : undefined}
				>
					<Icon class="size-5" aria-hidden="true" />
					{t(item.label)}
				</a>
			</li>
		{/each}
	</ul>
</nav>
