<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();
</script>

<div class="text-text-muted my-5 flex items-center gap-3 text-sm" role="separator">
	<span class="bg-border h-px flex-1"></span>
	{t('auth.or')}
	<span class="bg-border h-px flex-1"></span>
</div>
