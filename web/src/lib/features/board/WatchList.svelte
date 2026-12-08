<script lang="ts">
	// /watch: rated games in progress from `/pub/v1/live`, refreshed every 10 s while the tab is
	// visible (slower after errors). Opening a game watches it over the guest socket.
	import {
		arenaEndpoints,
		fetchLive,
		formatControl,
		type LiveList
	} from '#lib/arena-client/index.js';
	import EmptyState from '#lib/components/site/EmptyState.svelte';
	import ErrorState from '#lib/components/site/ErrorState.svelte';
	import ListSkeleton from '#lib/components/site/ListSkeleton.svelte';
	import LiveDot from '#lib/components/site/LiveDot.svelte';
	import { useI18n } from '#lib/i18n/index.js';

	let { arenaUrl }: { arenaUrl: string } = $props();
	const { t, localized } = useI18n();

	const REFRESH_MS = 10_000;
	const MAX_BACKOFF_MS = 60_000;

	let list = $state<LiveList | null>(null);
	let failed = $state(false);
	let failures = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function load(): Promise<void> {
		clearTimeout(timer);
		try {
			list = await fetchLive(arenaEndpoints(arenaUrl));
			failed = false;
			failures = 0;
		} catch {
			failures += 1;
			failed = list === null;
		}
		schedule();
	}

	function schedule(): void {
		clearTimeout(timer);
		if (document.visibilityState !== 'visible') return;
		const delay = Math.min(MAX_BACKOFF_MS, REFRESH_MS * 2 ** failures);
		timer = setTimeout(load, delay);
	}

	$effect(() => {
		void load();
		const onVisibility = () => {
			if (document.visibilityState === 'visible') void load();
			else clearTimeout(timer);
		};
		document.addEventListener('visibilitychange', onVisibility);
		return () => {
			clearTimeout(timer);
			document.removeEventListener('visibilitychange', onVisibility);
		};
	});

	function retry(): void {
		failed = false;
		list = null;
		void load();
	}
</script>

{#if failed}
	<ErrorState message={t('play.watch.error')} onretry={retry} />
{:else if list === null}
	<ListSkeleton rows={4} />
{:else if list.games.length === 0}
	<EmptyState message={t('play.watch.empty')} />
{:else}
	<ul class="flex flex-col gap-2">
		{#each list.games as game (game.id)}
			<li>
				<a
					href={localized(`/game/${game.id}`)}
					class="bg-surface hover:bg-surface-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl p-3 focus-visible:outline-2 focus-visible:outline-(--ring)"
					aria-label={t('play.watch.open', { white: game.w.name, black: game.b.name })}
				>
					<LiveDot />
					<span class="min-w-0 flex-1 truncate font-semibold">
						{t('play.watch.vs', {
							white: `${game.w.name} (${Math.round(game.w.r)})`,
							black: `${game.b.name} (${Math.round(game.b.r)})`
						})}
					</span>
					<span class="text-text-muted text-sm tabular-nums">
						{formatControl(game.init, game.inc)} · {t('play.watch.ply', {
							n: Math.ceil(game.ply / 2)
						})} · {t('play.watch.lastMove', {
							s: Math.round(game.last_move_age_ms / 1000)
						})}
					</span>
				</a>
			</li>
		{/each}
	</ul>
{/if}
