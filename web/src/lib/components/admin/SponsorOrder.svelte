<script lang="ts">
	import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import GripVerticalIcon from '@lucide/svelte/icons/grip-vertical';
	import { flip } from 'svelte/animate';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { TIER_KEYS, moveId, sameOrder } from '#lib/features/admin/sponsors/model.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import AdminActionForm from './AdminActionForm.svelte';
	import SponsorLogoThumb from './SponsorLogoThumb.svelte';

	type Entry = {
		id: string;
		name: string;
		tier: string;
		logo: { hash: string; ext: string } | null;
	};

	/**
	 * The display order of the sponsors: drag a handle, or use the move buttons (the keyboard and
	 * touch way); one "save order" posts the whole sequence in a single audited action.
	 */
	let { entries }: { entries: Entry[] } = $props();
	const { t, locale } = useI18n();

	let local = $state<string[] | null>(null);
	const saved = $derived(entries.map((entry) => entry.id));
	const order = $derived(local ?? saved);
	const byId = $derived(new Map(entries.map((entry) => [entry.id, entry])));
	const rows = $derived(order.flatMap((id) => byId.get(id) ?? []));
	const dirty = $derived(!sameOrder(order, saved));
	let dragging = $state<string | null>(null);
	let status = $state('');
	const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

	function move(from: number, to: number) {
		local = moveId(order, from, to);
		const id = local[Math.max(0, Math.min(local.length - 1, to))];
		const entry = id ? byId.get(id) : undefined;
		status = entry
			? t('admin.sponsors.order.moved', { name: entry.name, n: local.indexOf(entry.id) + 1 })
			: '';
	}
</script>

<AdminActionForm
	action={actionUrl('reorder', locale)}
	successText={t('admin.sponsors.order.saved')}
	onsuccess={() => {
		local = null;
	}}
>
	{#snippet children({ busy })}
		<input type="hidden" name="order" value={order.join(',')} />
		<ol class="grid grid-cols-[minmax(0,1fr)] gap-1.5" data-testid="sponsor-order">
			{#each rows as entry, index (entry.id)}
				{@const id = entry.id}
				<li
					class="bg-surface-2 border-border flex min-w-0 items-center gap-2 rounded-xl border p-2 {dragging ===
					id
						? 'opacity-60'
						: ''}"
					draggable="true"
					ondragstart={() => (dragging = id)}
					ondragend={() => (dragging = null)}
					ondragover={(event) => event.preventDefault()}
					ondrop={(event) => {
						event.preventDefault();
						if (dragging && dragging !== id) move(order.indexOf(dragging), index);
						dragging = null;
					}}
					animate:flip={{ duration: reduced() ? 0 : 200 }}
					data-testid="order-row"
				>
					<span class="text-text-muted cursor-grab" aria-hidden="true">
						<GripVerticalIcon class="size-4" />
					</span>
					<span class="text-text-muted w-6 text-right text-sm tabular-nums"
						>{index + 1}</span
					>
					<SponsorLogoThumb logo={entry.logo} name={entry.name} width={48} height={32} />
					<span class="text-text min-w-0 flex-1 truncate text-sm font-semibold"
						>{entry.name}</span
					>
					<span class="text-text-muted hidden text-xs sm:inline"
						>{t(TIER_KEYS[entry.tier as keyof typeof TIER_KEYS])}</span
					>
					<button
						type="button"
						class="hover:bg-surface text-text inline-flex size-11 items-center justify-center rounded-full disabled:opacity-40"
						aria-label={t('admin.sponsors.order.up', { name: entry.name })}
						disabled={index === 0}
						onclick={() => move(index, index - 1)}
						data-testid="order-up"
					>
						<ArrowUpIcon class="size-4" aria-hidden="true" />
					</button>
					<button
						type="button"
						class="hover:bg-surface text-text inline-flex size-11 items-center justify-center rounded-full disabled:opacity-40"
						aria-label={t('admin.sponsors.order.down', { name: entry.name })}
						disabled={index === order.length - 1}
						onclick={() => move(index, index + 1)}
						data-testid="order-down"
					>
						<ArrowDownIcon class="size-4" aria-hidden="true" />
					</button>
				</li>
			{/each}
		</ol>
		<p class="sr-only" role="status">{status}</p>
		<div class="mt-3 flex flex-wrap items-center gap-2">
			<SuiButton
				type="submit"
				size="sm"
				disabled={!dirty}
				loading={busy}
				data-testid="order-save"
			>
				{t('admin.sponsors.order.save')}
			</SuiButton>
			{#if dirty}
				<SuiButton type="button" size="sm" variant="ghost" onclick={() => (local = null)}>
					{t('admin.ui.reset')}
				</SuiButton>
			{/if}
		</div>
	{/snippet}
</AdminActionForm>
