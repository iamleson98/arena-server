<script lang="ts">
	import { formatPoints } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import PlayerAvatar from './PlayerAvatar.svelte';
	import RankDelta from './RankDelta.svelte';
	import RankMedal from './RankMedal.svelte';
	import Sparkline from './Sparkline.svelte';
	import TitleChip from './TitleChip.svelte';

	interface Row {
		userId: string;
		username: string;
		title: string | null;
		points: number;
		countedCount: number;
		provisional?: boolean;
	}

	let {
		row,
		rank,
		me = false,
		moved = false,
		delta = null,
		bestRanks = null
	}: {
		row: Row;
		rank: number;
		me?: boolean;
		moved?: boolean;
		delta?: number | null;
		bestRanks?: number[] | null;
	} = $props();
	const { t, locale, localized } = useI18n();
</script>

<a
	href={localized(`/players/${row.userId}`)}
	class="s-row"
	class:moved
	data-me={me}
	data-testid="standing-row"
	data-user={row.userId}
>
	<RankMedal {rank} />
	<PlayerAvatar userId={row.userId} username={row.username} />
	<span class="min-w-0">
		<b class="text-text flex items-center gap-1.5 text-[15px] leading-5 font-semibold">
			<span class="truncate">{row.username}</span>
			<TitleChip title={row.title} />
			{#if me}<span class="text-primary text-xs font-bold">{t('site.you')}</span>{/if}
		</b>
		<small class="text-text-muted flex items-center gap-2 text-xs leading-4">
			{t('site.tournamentsCount', { n: row.countedCount })}
			{#if bestRanks && bestRanks.length > 0}<Sparkline ranks={bestRanks} />{/if}
		</small>
	</span>
	<span class="text-right">
		<b class="text-text block text-[17px] leading-[22px] font-bold tabular-nums">
			{formatPoints(row.points, locale)}{#if row.provisional}<span
					class="text-text-muted"
					title={t('site.provisional')}>*</span
				>{/if}
		</b>
		<RankDelta {delta} />
	</span>
</a>
