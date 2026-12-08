<script lang="ts">
	import { page } from '$app/state';
	import { useI18n } from '#lib/i18n/index.js';
	import { DEFAULT_LOCALE, localeInfo, localePath, splitLocalePath } from '#lib/i18n/locales.js';

	const { locale, t } = useI18n();

	// The other language's address for the same page: the language is the path, never a cookie.
	const target = $derived(locale === DEFAULT_LOCALE ? 'en' : DEFAULT_LOCALE);
	const href = $derived(
		localePath(splitLocalePath(page.url.pathname).path, target) + page.url.search
	);
</script>

<a
	{href}
	hreflang={localeInfo(target).hreflang}
	lang={localeInfo(target).hreflang}
	class="text-text-muted hover:text-text inline-flex h-11 min-w-11 items-center justify-center rounded-full px-2 text-sm font-semibold"
	aria-label="{t('lang.short')}: {t('lang.switchTo')}"
	title={t('lang.switchTo')}
	data-sveltekit-reload
>
	{t('lang.short')}
</a>
