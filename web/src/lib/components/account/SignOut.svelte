<script lang="ts">
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';

	// Sign out is a same-origin form POST (never a link): a cross-site page cannot trigger it.
	let { returnTo }: { returnTo: string } = $props();

	const { t } = useI18n();
</script>

<div class="flex flex-wrap gap-3">
	<form method="POST" action="/auth/logout">
		<input type="hidden" name="returnTo" value={returnTo} />
		<SuiButton type="submit" variant="outline" class="min-h-11"
			>{t('account.signOut')}</SuiButton
		>
	</form>
	<form method="POST" action="/auth/logout-all">
		<input type="hidden" name="returnTo" value={returnTo} />
		<SuiButton type="submit" variant="ghost" class="min-h-11">
			{t('account.signOutAll')}
		</SuiButton>
	</form>
</div>
