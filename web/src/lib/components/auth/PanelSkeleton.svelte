<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';

	// What a link page shows until it has read its link (the server render and the first paint).
	const { t } = useI18n();
</script>

<div class="grid gap-3" role="status" aria-busy="true" aria-label={t('auth.loading')}>
	<SuiSkeleton class="h-11 w-full" />
	<SuiSkeleton class="h-11 w-full" />
	<SuiSkeleton class="h-11 w-2/3" />
</div>
