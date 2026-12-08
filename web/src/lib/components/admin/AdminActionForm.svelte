<script lang="ts" module>
	export type ActionFormState = { busy: boolean; error: string | null; done: boolean };
</script>

<script lang="ts">
	import type { enhance } from '$app/forms';
	import type { Snippet } from 'svelte';
	import { adminEnhance } from '#lib/admin/adminEnhance.js';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';

	/**
	 * A plain admin form (one button, or a few hidden fields) posting to a `+page.server.ts` action
	 * through `adminEnhance`: a missing step-up opens the dialog and re-sends the form; a refusal or a
	 * failure is shown as the form's own message, in the page's language, and never as the error page.
	 * `onsuccess` runs only for a real `success` result (a redirect is followed by `update`).
	 */
	let {
		action,
		class: className = '',
		successText,
		onsuccess,
		children
	}: {
		action: string;
		class?: string;
		/** Said under the form after a success (a status region). */
		successText?: string;
		onsuccess?: (data: unknown) => void | Promise<void>;
		children: Snippet<[ActionFormState]>;
	} = $props();

	type SubmitFunction = NonNullable<Parameters<typeof enhance>[1]>;

	let busy = $state(false);
	let error = $state<string | null>(null);
	let done = $state(false);

	const submit: SubmitFunction = () => {
		busy = true;
		error = null;
		done = false;
		return async ({ result, update }) => {
			busy = false;
			if (result.type === 'error') {
				error = (result.error as { message?: string } | undefined)?.message ?? '';
				return;
			}
			if (result.type === 'failure') {
				error = (result.data as { message?: string } | undefined)?.message ?? '';
				return;
			}
			await update({ reset: false });
			if (result.type === 'success') {
				done = true;
				await onsuccess?.(result.data);
			}
		};
	};
</script>

<form method="POST" {action} class={className} use:adminEnhance={submit}>
	{@render children({ busy, error, done })}
	{#if error}
		<Alert variant="destructive" class="mt-3">
			<AlertDescription>{error}</AlertDescription>
		</Alert>
	{/if}
	{#if done && successText}
		<p class="text-success mt-2 text-sm" role="status">{successText}</p>
	{/if}
</form>
