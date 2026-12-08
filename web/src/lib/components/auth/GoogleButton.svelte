<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	// Google sign-in (or linking, on `/me`) starts with a same-origin form POST, never a link:
	// another site cannot start one in this browser. The answer is a redirect to Google.
	let {
		returnTo,
		link = false,
		label
	}: { returnTo: string; link?: boolean; label?: string } = $props();

	const { t } = useI18n();
</script>

<form method="POST" action="/auth/google">
	<input type="hidden" name="returnTo" value={returnTo} />
	{#if link}<input type="hidden" name="purpose" value="link" />{/if}
	<SuiButton type="submit" variant="outline" class="min-h-11 w-full">
		{label ?? t('auth.google')}
	</SuiButton>
</form>
