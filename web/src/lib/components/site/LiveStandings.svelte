<script lang="ts">
	import { flip } from 'svelte/animate';
	import { isLiveBody, movedKeys, pollDelay, rowsFromBody } from '#lib/features/live.js';
	import { useMe } from '#lib/features/me.svelte.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { RankedPlayer } from '#lib/server/portal/types.js';
	import DataAge from './DataAge.svelte';
	import EmptyState from './EmptyState.svelte';
	import StandingRow from './StandingRow.svelte';

	let {
		initial,
		ageMs,
		stale
	}: { initial: RankedPlayer[]; ageMs: number | null | undefined; stale: boolean } = $props();

	const { t, localized } = useI18n();
	const me = useMe();
	// rows carry the public name only; the signed-in player's is the `displayName` of /api/me
	const myName = $derived(me?.user?.displayName ?? null);

	let polled = $state(false);
	let rows = $state<RankedPlayer[]>([]);
	let mine = $state<RankedPlayer | null>(null);
	let moved = $state<Set<string>>(new Set());
	let polledAge = $state<number | null>(null);
	let offline = $state(false);
	let serverStale = $state(false);
	// Until the first poll answers, the server render is what is shown.
	const shown = $derived(polled ? rows : initial);
	const age = $derived(polled ? polledAge : ageMs);
	const isStale = $derived(offline || (polled ? serverStale : stale));

	const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

	async function pull(): Promise<boolean> {
		try {
			const limit = me?.user ? 100 : 10;
			const response = await fetch(`/api/live/standings?limit=${limit}`);
			if (!response.ok) return false;
			const body: unknown = await response.json();
			if (!isLiveBody(body)) return false;
			const before = polled ? rows : initial;
			const next = rowsFromBody(body);
			const top = next.slice(0, 10);
			moved = movedKeys(before, top);
			rows = top;
			polled = true;
			mine = myName === null ? null : (next.find((r) => r.name === myName) ?? null);
			polledAge = body.age.live ?? body.age.official;
			serverStale = body.sync.stale;
			return true;
		} catch {
			return false;
		}
	}

	$effect(() => {
		let failures = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopped = false;
		const loop = async () => {
			if (stopped) return;
			if (!document.hidden) {
				const ok = await pull();
				failures = ok ? 0 : failures + 1;
				offline = failures >= 2;
			}
			if (!stopped) timer = setTimeout(loop, pollDelay(failures));
		};
		timer = setTimeout(loop, pollDelay(0));
		const onVisible = () => {
			if (document.hidden) return;
			clearTimeout(timer);
			void loop();
		};
		document.addEventListener('visibilitychange', onVisible);
		return () => {
			stopped = true;
			clearTimeout(timer);
			document.removeEventListener('visibilitychange', onVisible);
		};
	});

	// A signed-in player's row appears once `me` has loaded.
	$effect(() => {
		if (me?.user) void pull();
	});

	// Beyond the first 100 rows of the poll, the player's own official row comes from their
	// participation view, so they always see their rank.
	const own = $derived<RankedPlayer | null>(
		mine ??
			(me?.user && me.standing
				? {
						name: me.user.displayName,
						rank: me.standing.rank,
						officialRank: me.standing.rank,
						pointsNum: me.standing.pointsNum,
						points: me.standing.points,
						countedCount: me.standing.countedCount,
						provisional: false,
						rankDelta: null
					}
				: null)
	);
	const pinned = $derived(own && !shown.some((r) => r.name === own.name) ? own : null);
</script>

<div class="mb-2.5"><DataAge ageMs={age} stale={isStale} live /></div>

{#if shown.length === 0}
	<EmptyState message={t('site.standings.empty')} />
{:else}
	<ol class="flex flex-col gap-1.5" data-testid="top10">
		{#each shown as row (row.name)}
			<li animate:flip={{ duration: reduced() ? 0 : 300 }}>
				<StandingRow
					{row}
					rank={row.rank}
					me={row.name === myName}
					moved={moved.has(row.name)}
					delta={row.rankDelta}
				/>
			</li>
		{/each}
	</ol>
	{#if pinned}
		<p class="text-text-muted my-1 text-center tracking-[0.3em]" aria-hidden="true">···</p>
		<div data-testid="pinned-row">
			<StandingRow row={pinned} rank={pinned.rank} me delta={pinned.rankDelta} />
		</div>
	{/if}
{/if}
<a
	href={localized('/standings')}
	class="text-primary mt-2 inline-flex min-h-11 items-center text-sm font-semibold"
>
	{t('site.viewAll')} ›
</a>
