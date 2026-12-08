<script lang="ts">
	import { page } from '$app/state';
	import { adminHref } from '#lib/features/admin/format.js';
	import { ADMIN_NAV, activeNavPath } from '#lib/features/admin/shell/nav.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { onnavigate }: { onnavigate?: () => void } = $props();
	const { t, locale } = useI18n();
	const current = $derived(activeNavPath(page.url.pathname));
</script>

<!-- no hover prefetch in the console: a prefetch of an evidence page would be refused -->
<nav aria-label={t('admin.nav.label')} data-sveltekit-preload-data="off">
	{#each ADMIN_NAV as group (group.title)}
		<p
			class="text-text-muted mt-5 mb-1 px-3 text-xs font-bold tracking-wider uppercase first:mt-0"
		>
			{t(group.title)}
		</p>
		<ul class="grid gap-0.5">
			{#each group.items as item (item.path)}
				<li>
					<a
						href={adminHref(item.path, locale)}
						class="hover:text-text hover:bg-surface-2 flex min-h-11 items-center rounded-xl px-3 text-sm font-medium transition-colors {current ===
						item.path
							? 'text-text bg-surface-2'
							: 'text-text-muted'}"
						aria-current={current === item.path ? 'page' : undefined}
						data-sveltekit-reload={item.reload ? '' : undefined}
						onclick={onnavigate}
					>
						{t(item.label)}
					</a>
				</li>
			{/each}
		</ul>
	{/each}
</nav>
