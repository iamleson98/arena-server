<script lang="ts">
	import { onMount } from 'svelte';
	import { formatIct } from '#lib/features/admin/format.js';
	import { useI18n } from '#lib/i18n/index.js';

	// A stored instant, shown on the Vietnam clock (the console's working time) and, when the
	// viewer's device is on another zone, on theirs too. The local zone is only known in the
	// browser, so it is added after mount (the server render and the first paint agree).
	let { at, class: className = '' }: { at: number; class?: string } = $props();
	const { t, locale } = useI18n();

	let local = $state('');
	onMount(() => {
		// the same wall clock as Vietnam (whatever the zone is called) needs no second line
		if (new Date(at).getTimezoneOffset() === -7 * 60) return;
		const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		local = new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
			timeZone: zone,
			day: '2-digit',
			month: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
			timeZoneName: 'short'
		}).format(at);
	});
</script>

<time datetime={new Date(at).toISOString()} class="tabular-nums {className}">
	{formatIct(at, locale)} <span class="text-text-muted">ICT</span>{#if local}
		<span class="text-text-muted block text-xs"
			>{t('adminseason.time.local', { time: local })}</span
		>
	{/if}
</time>
