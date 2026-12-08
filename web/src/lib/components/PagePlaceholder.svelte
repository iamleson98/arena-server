<script lang="ts">
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';

	let { title }: { title: TranslationKey } = $props();

	const { t } = useI18n();
</script>

<svelte:head>
	<title>{t(title)} · {t('app.name')}</title>
	<meta name="description" content={t('page.home.description')} />
</svelte:head>

<section class="mx-auto max-w-[70rem] px-(--gutter) py-8">
	<h1 class="text-text">{t(title)}</h1>

	<div class="mt-6 grid gap-4" role="status" aria-label={t('placeholder.loading')}>
		<SuiSkeleton class="h-28 w-full rounded-(--radius-card)" />
		<SuiSkeleton class="h-16 w-full rounded-(--radius-card)" />
		<SuiSkeleton class="h-16 w-full rounded-(--radius-card)" />
	</div>

	<div
		class="bg-surface border-border mt-6 rounded-(--radius-card) border p-8 text-center"
		style="box-shadow: var(--shadow-card)"
	>
		<h2 class="text-text">{t('placeholder.comingSoon')}</h2>
		<p class="text-text-muted mt-2">{t('placeholder.comingSoonBody')}</p>
	</div>
</section>
