<script lang="ts">
	import { SuiButton } from '#lib/sui/button/index.js';
	import { AUTH_ERROR_ACTIONS, AUTH_ERROR_MESSAGES } from './messages.js';

	let { data } = $props();

	const message = $derived(AUTH_ERROR_MESSAGES[data.reason]);
</script>

<svelte:head>
	<title>{message.vi.title} · {message.en.title}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-[40rem] px-(--gutter) py-12">
	<div
		class="bg-surface border-border rounded-(--radius-card) border p-8"
		style="box-shadow: var(--shadow-card)"
		role="alert"
	>
		<h1 class="text-text" lang="vi">{message.vi.title}</h1>
		<p class="text-text-muted mt-2" lang="vi">{message.vi.body}</p>
		<h2 class="text-text mt-6" lang="en">{message.en.title}</h2>
		<p class="text-text-muted mt-2" lang="en">{message.en.body}</p>
		<div class="mt-6 flex flex-wrap gap-3">
			<SuiButton href="/auth/login" data-sveltekit-reload
				>{AUTH_ERROR_ACTIONS.retry}</SuiButton
			>
			<SuiButton href="/" variant="outline">{AUTH_ERROR_ACTIONS.home}</SuiButton>
		</div>
	</div>
</section>
