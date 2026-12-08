<script lang="ts">
	import MegaphoneIcon from '@lucide/svelte/icons/megaphone';
	import XIcon from '@lucide/svelte/icons/x';
	import { useI18n } from '#lib/i18n/index.js';
	import type { ActiveAnnouncement } from '#lib/server/participation/announcements.js';

	let { announcement }: { announcement: ActiveAnnouncement | null } = $props();
	const { t, locale } = useI18n();

	const KEY = 'arena-dismissed-announcement';
	let dismissed = $state<string | null>(null);
	$effect(() => {
		try {
			dismissed = localStorage.getItem(KEY);
		} catch {
			dismissed = null;
		}
	});
	const open = $derived(announcement !== null && dismissed !== announcement.id);

	function dismiss() {
		if (!announcement) return;
		dismissed = announcement.id;
		try {
			localStorage.setItem(KEY, announcement.id);
		} catch {
			// storage blocked: hidden for this visit only
		}
	}
</script>

{#if announcement}
	<div
		class="s-collapse"
		data-open={open}
		data-testid="announcement"
		role="region"
		aria-label={t('site.announcement')}
	>
		<div
			style="background: color-mix(in srgb, var(--primary) 14%, var(--bg)); border-bottom: 1px solid var(--border)"
		>
			<div
				class="mx-auto flex max-w-[70rem] items-center gap-2.5 px-(--gutter) py-1 text-sm leading-5"
			>
				<MegaphoneIcon class="text-primary size-5 flex-none" aria-hidden="true" />
				<p class="flex-1 py-1.5">
					{locale === 'vi' ? announcement.textVi : announcement.textEn}
				</p>
				<button
					type="button"
					class="text-text-muted hover:text-text inline-flex size-11 flex-none items-center justify-center rounded-full"
					aria-label={t('site.close')}
					onclick={dismiss}
					tabindex={open ? 0 : -1}
				>
					<XIcon class="size-5" aria-hidden="true" />
				</button>
			</div>
		</div>
	</div>
{/if}
