<script lang="ts">
	import { page } from '$app/state';
	import { SvelteURLSearchParams } from 'svelte/reactivity';
	import { useI18n } from '#lib/i18n/index.js';

	// `/admin/**` is outside `[[lang]]`: the other language is the same page with `?lang=`.
	const { locale, t } = useI18n();
	const target = $derived(locale === 'vi' ? 'en' : 'vi');
	const href = $derived.by(() => {
		const query = new SvelteURLSearchParams(page.url.searchParams.toString());
		if (target === 'vi') query.delete('lang');
		else query.set('lang', 'en');
		const text = query.toString();
		return `${page.url.pathname}${text ? `?${text}` : ''}`;
	});
</script>

<a
	{href}
	hreflang={target}
	lang={target}
	class="text-text-muted hover:text-text inline-flex h-11 min-w-11 items-center justify-center rounded-full px-2 text-sm font-semibold"
	aria-label="{t('lang.short')}: {t('lang.switchTo')}"
	title={t('lang.switchTo')}
	data-sveltekit-reload
>
	{t('lang.short')}
</a>
