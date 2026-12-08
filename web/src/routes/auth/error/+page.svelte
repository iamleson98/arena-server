<script lang="ts">
	import { translate, type TranslationKey } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	let { data } = $props();

	const text = (locale: 'vi' | 'en', part: 'title' | 'body') =>
		translate(locale, `auth.error.${data.reason}.${part}` as TranslationKey);
	const both = (key: TranslationKey) => `${translate('vi', key)} · ${translate('en', key)}`;
</script>

<svelte:head>
	<title>{text('vi', 'title')} · {text('en', 'title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[40rem] px-(--gutter) py-12">
	<div
		class="bg-surface border-border rounded-(--radius-card) border p-8"
		style="box-shadow: var(--shadow-card)"
		role="alert"
	>
		<h1 class="text-text" lang="vi">{text('vi', 'title')}</h1>
		<p class="text-text-muted mt-2" lang="vi">{text('vi', 'body')}</p>
		<h2 class="text-text mt-6" lang="en">{text('en', 'title')}</h2>
		<p class="text-text-muted mt-2" lang="en">{text('en', 'body')}</p>
		<div class="mt-6 flex flex-wrap gap-3">
			<SuiButton href="/signin">{both('auth.error.retry')}</SuiButton>
			<SuiButton href="/" variant="outline">{both('auth.error.home')}</SuiButton>
		</div>
	</div>
</section>
