<script lang="ts">
	import TimerIcon from '@lucide/svelte/icons/timer';
	import SwordsIcon from '@lucide/svelte/icons/swords';
	import UsersIcon from '@lucide/svelte/icons/users';
	import { PERF_KEYS, clockLabel } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { TournamentCard } from '#lib/server/portal/types.js';

	let { card, players = true }: { card: TournamentCard; players?: boolean } = $props();
	const { t } = useI18n();
	const chip =
		'bg-surface-2 border-border inline-flex min-h-6 items-center gap-1 rounded-full border px-2.5 text-xs font-semibold whitespace-nowrap';
</script>

<ul class="flex flex-wrap gap-1.5">
	<li class={chip}>
		<TimerIcon class="size-3.5" aria-hidden="true" />{clockLabel(card.clock)}
	</li>
	{#if card.perf}
		<li class={chip}>{PERF_KEYS[card.perf] ? t(PERF_KEYS[card.perf]!) : card.perf}</li>
	{/if}
	<li class={chip}>
		<SwordsIcon class="size-3.5" aria-hidden="true" />{t(`site.kind.${card.kind}`)}
	</li>
	{#if players && card.playersCount > 0}
		<li class={chip}>
			<UsersIcon class="size-3.5" aria-hidden="true" />{t('site.players', {
				n: card.playersCount
			})}
		</li>
	{/if}
</ul>
