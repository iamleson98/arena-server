<script lang="ts">
	import { SuiButton } from '#lib/sui/button/index.js';
	import { useI18n } from '#lib/i18n/index.js';

	let { message, onretry }: { message: string; onretry: () => void } = $props();
	const { t } = useI18n();
</script>

<div class="flex flex-col items-center gap-3 px-2 py-6 text-center" role="alert">
	<p class="text-text">{message}</p>
	<SuiButton variant="outline" onclick={onretry}>{t('site.retry')}</SuiButton>
</div>
