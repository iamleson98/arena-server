<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	// loading (skeleton), error (message + retry) or the content: one place for the states every
	// account view has to render.
	let {
		state,
		onretry,
		skeleton,
		children
	}: {
		state: 'loading' | 'error' | 'ready';
		onretry: () => void;
		skeleton: Snippet;
		children: Snippet;
	} = $props();

	const { t } = useI18n();
</script>

{#if state === 'loading'}
	<div role="status" aria-busy="true" aria-label={t('account.state.loading')}>
		{@render skeleton()}
	</div>
{:else if state === 'error'}
	<Alert variant="destructive" role="alert">
		<AlertDescription>
			<p>{t('account.state.error')}</p>
			<div class="mt-3">
				<SuiButton variant="outline" size="md" class="min-h-11" onclick={onretry}>
					{t('account.state.retry')}
				</SuiButton>
			</div>
		</AlertDescription>
	</Alert>
{:else}
	{@render children()}
{/if}
