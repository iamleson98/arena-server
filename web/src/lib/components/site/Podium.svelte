<script lang="ts">
	import TrophyIcon from '@lucide/svelte/icons/trophy';
	import { formatPoints } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PodiumPreview } from '#lib/server/portal/types.js';
	import PlayerAvatar from './PlayerAvatar.svelte';

	let { preview }: { preview: PodiumPreview } = $props();
	const { t, locale, localized } = useI18n();

	const slots = $derived(
		[2, 1, 3].map((place) => ({
			place,
			who: preview.places.find((p) => p.place === place) ?? null
		}))
	);
</script>

<div class="grid grid-cols-[1fr_1.18fr_1fr] items-end gap-2 pt-2 md:gap-4" data-testid="podium">
	{#each slots as { place, who } (place)}
		<div class="s-pc flex min-w-0 flex-col items-center text-center" data-place={place}>
			{#if who}
				<TrophyIcon class="mb-1 h-6 w-6" style="color: var(--mc)" aria-hidden="true" />
				<a
					href={localized(`/players/${who.userId}`)}
					class="flex max-w-full flex-col items-center rounded-lg"
				>
					<span
						class="rounded-full"
						style="box-shadow: 0 0 0 3px var(--surface), 0 0 0 5px var(--mc)"
					>
						<PlayerAvatar
							userId={who.userId}
							username={who.username}
							size={place === 1 ? 56 : 48}
						/>
					</span>
					<b
						class="mt-2.5 block max-w-full truncate text-[13px] leading-[18px] font-semibold"
						>{who.username}</b
					>
				</a>
				<span class="text-lg leading-6 font-bold tabular-nums"
					>{formatPoints(who.points, locale)}</span
				>
				<small class="text-text-muted text-xs">{t('site.pts')}</small>
			{:else}
				<span class="text-text-muted py-6 text-sm" aria-hidden="true">–</span>
			{/if}
			<div class="s-ped" aria-hidden="true">{place}</div>
		</div>
	{/each}
</div>
