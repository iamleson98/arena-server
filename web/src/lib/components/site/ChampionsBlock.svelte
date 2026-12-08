<script lang="ts">
	import TrophyIcon from '@lucide/svelte/icons/trophy';
	import { formatPoints } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { ChampionSeason } from '#lib/server/portal/types.js';
	import EmptyState from './EmptyState.svelte';
	import PlayerAvatar from './PlayerAvatar.svelte';
	import RankMedal from './RankMedal.svelte';

	let { seasons }: { seasons: ChampionSeason[] } = $props();
	const { t, locale, localized } = useI18n();
</script>

{#if seasons.length === 0}
	<EmptyState message={t('site.champions.empty')} />
{:else}
	<div class="grid grid-cols-[minmax(0,1fr)] gap-4 md:grid-cols-2" data-testid="champions">
		{#each seasons as s (s.seasonId)}
			<div class="bg-surface-2 rounded-[1.125rem] p-4">
				<h3 class="mb-3 flex items-center gap-2 text-base font-bold">
					<TrophyIcon
						class="size-5"
						style="color: var(--accent-text)"
						aria-hidden="true"
					/>
					{s.seasonName}
				</h3>
				<ol class="flex flex-col gap-2">
					{#each s.places as p (p.userId)}
						<li>
							<a
								href={localized(`/players/${p.userId}`)}
								class="flex min-h-11 items-center gap-3 rounded-xl"
							>
								<RankMedal rank={p.rank} />
								<PlayerAvatar userId={p.userId} username={p.username} size={36} />
								<span class="text-text min-w-0 flex-1 truncate font-semibold"
									>{p.username}</span
								>
								{#if p.points !== null}
									<span class="text-text-muted text-sm tabular-nums"
										>{formatPoints(p.points, locale)} {t('site.pts')}</span
									>
								{/if}
							</a>
						</li>
					{/each}
				</ol>
			</div>
		{/each}
	</div>
{/if}
