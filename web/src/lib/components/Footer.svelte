<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';

	const { t, localized } = useI18n();
</script>

<footer class="border-border text-text-muted mt-16 border-t py-8 text-sm">
	<div class="mx-auto flex max-w-[70rem] flex-col gap-3 px-(--gutter)">
		<nav class="flex flex-wrap gap-x-5 gap-y-2" aria-label={t('nav.main')}>
			<a href={localized('/rules')} class="hover:text-text">{t('footer.rules')}</a>
			<a href={localized('/sponsors')} class="hover:text-text">{t('footer.sponsors')}</a>
			<a
				href="https://www.hocvui.org/"
				class="hover:text-text"
				rel="noopener noreferrer"
				target="_blank">{t('footer.hocvui')}</a
			>
		</nav>
		<p>{t('footer.disclaimer')}</p>
	</div>
</footer>
