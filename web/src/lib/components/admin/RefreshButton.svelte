<script lang="ts">
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import { invalidateAll } from '$app/navigation';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	// A person's own reload of the page's data: the console never polls.
	const { t } = useI18n();
	let busy = $state(false);
	async function refresh() {
		busy = true;
		try {
			await invalidateAll();
		} finally {
			busy = false;
		}
	}
</script>

<SuiButton variant="outline" size="sm" startIcon={RefreshCwIcon} loading={busy} onclick={refresh}>
	{t('admin.ui.refresh')}
</SuiButton>
