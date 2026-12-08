<script lang="ts">
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import { formatMoney } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PublicSponsor, PublicSponsors } from '#lib/server/sponsors/service.js';
	import SponsorLink from './SponsorLink.svelte';
	import SponsorLogo from './SponsorLogo.svelte';

	let { sponsors }: { sponsors: PublicSponsors } = $props();
	const { t, locale } = useI18n();

	const blurb = (s: PublicSponsor) => (locale === 'vi' ? s.blurbVi : s.blurbEn);
	const all = $derived([
		...sponsors.title,
		...sponsors.gold,
		...sponsors.silver,
		...sponsors.bronze
	]);

	// One impression beacon per page view, once the block is on screen; no third-party scripts.
	let root = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!root || all.length === 0 || typeof IntersectionObserver === 'undefined') return;
		const ids = all.map((s) => s.id);
		const observer = new IntersectionObserver((entries) => {
			if (!entries.some((entry) => entry.isIntersecting)) return;
			observer.disconnect();
			try {
				navigator.sendBeacon(
					'/api/i',
					new Blob([JSON.stringify({ ids })], { type: 'application/json' })
				);
			} catch {
				// a beacon has nobody to tell
			}
		});
		observer.observe(root);
		return () => observer.disconnect();
	});
</script>

{#snippet amount(s: PublicSponsor)}
	{#if s.amount !== undefined && s.currency}
		<span class="text-text-muted text-xs font-semibold"
			>{formatMoney(s.amount, s.currency, locale)}</span
		>
	{/if}
{/snippet}

<div bind:this={root} data-testid="sponsors">
	{#each sponsors.title as s (s.id)}
		<div class="s-title-border" data-testid="sponsor-title">
			<div
				class="bg-surface flex flex-col gap-3.5 rounded-[1.1rem] p-5 md:flex-row md:items-center md:gap-7 md:p-7"
			>
				<div class="flex flex-1 flex-col gap-2.5">
					<div class="flex items-center gap-3.5">
						<SponsorLogo sponsor={s} width={96} height={56} />
						<div>
							<p class="text-text-muted text-xs font-bold tracking-wider uppercase">
								{t('site.tier.title')}
							</p>
							<h3
								class="text-text text-[22px] leading-7 font-extrabold tracking-tight"
							>
								{s.name}
							</h3>
						</div>
					</div>
					<p class="text-text-muted text-[15px]">
						{blurb(s) || t('site.sponsor.tagline')}
					</p>
					{@render amount(s)}
				</div>
				<SponsorLink
					sponsor={s}
					class="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[var(--brand-from)] px-5 font-semibold text-white no-underline hover:brightness-110"
				>
					{t('site.sponsor.explore', { name: s.name })}
					<ExternalLinkIcon class="size-4" aria-hidden="true" />
				</SponsorLink>
			</div>
		</div>
	{/each}

	{#if sponsors.gold.length > 0}
		<h3
			class="text-accent-text mt-5 text-xs font-bold tracking-wider uppercase"
			style="color: var(--accent-text)"
		>
			{t('site.tier.gold')}
		</h3>
		<ul class="mt-3 grid gap-3 md:grid-cols-2">
			{#each sponsors.gold as s (s.id)}
				<li>
					<SponsorLink
						sponsor={s}
						class="bg-surface border-border hover:border-primary flex h-full items-center gap-3 rounded-(--radius-card) border p-3.5 no-underline transition-colors"
					>
						<SponsorLogo sponsor={s} width={72} height={56} />
						<span class="min-w-0">
							<b class="text-text block text-[15px] font-semibold">{s.name}</b>
							<small class="text-text-muted block text-[13px] leading-[18px]"
								>{blurb(s)}</small
							>
							{@render amount(s)}
						</span>
					</SponsorLink>
				</li>
			{/each}
		</ul>
	{/if}

	{#if sponsors.silver.length > 0}
		<h3 class="text-text-muted mt-5 text-xs font-bold tracking-wider uppercase">
			{t('site.tier.silver')}
		</h3>
		<ul class="mt-3 grid gap-3 md:grid-cols-3">
			{#each sponsors.silver as s (s.id)}
				<li>
					<SponsorLink
						sponsor={s}
						class="bg-surface border-border hover:border-primary flex h-full items-center gap-3 rounded-(--radius-card) border p-3 no-underline transition-colors"
					>
						<SponsorLogo sponsor={s} width={64} height={48} />
						<span class="min-w-0">
							<b class="text-text block text-sm font-semibold">{s.name}</b>
							<small class="text-text-muted block text-xs leading-4">{blurb(s)}</small
							>
						</span>
					</SponsorLink>
				</li>
			{/each}
		</ul>
	{/if}

	{#if sponsors.bronze.length > 0}
		<h3 class="text-text-muted mt-5 text-xs font-bold tracking-wider uppercase">
			{t('site.tier.bronze')}
		</h3>
		<ul class="mt-3 grid grid-cols-3 gap-2.5 md:grid-cols-6">
			{#each sponsors.bronze as s (s.id)}
				<li>
					<SponsorLink
						sponsor={s}
						class="s-bronze s-plate min-h-[4.75rem] w-full no-underline"
					>
						{#if s.logoUrl}
							<img
								src={s.logoUrl}
								alt={s.name}
								loading="lazy"
								decoding="async"
								width="96"
								height="48"
								class="h-12 w-24 max-w-full object-contain"
							/>
						{:else}
							<span class="text-xs font-semibold text-slate-700">{s.name}</span>
						{/if}
					</SponsorLink>
				</li>
			{/each}
		</ul>
	{/if}
</div>
