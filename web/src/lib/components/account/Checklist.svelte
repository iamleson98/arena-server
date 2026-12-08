<script lang="ts">
	import CheckIcon from '@lucide/svelte/icons/check';
	import XIcon from '@lucide/svelte/icons/x';
	import type { TranslationKey } from '#lib/i18n/index.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { EligibilityItem } from '#lib/features/account/types.js';

	// The eligibility checklist: each row ticks in turn (CSS delay, instant under reduced motion).
	// An unknown row (profile not read yet) shows a spinner and is announced as busy.
	let { items }: { items: EligibilityItem[] } = $props();

	const { t } = useI18n();
	const key = (suffix: string): TranslationKey => `account.check.${suffix}` as TranslationKey;
</script>

<ul class="check" aria-label={t('account.check.title')}>
	{#each items as item, i (item.key)}
		<li class="row" data-status={item.status} style="--i: {i}">
			<span class="box" aria-hidden="true">
				{#if item.status === 'pass'}
					<CheckIcon class="tick size-4" strokeWidth={3} />
				{:else if item.status === 'fail'}
					<XIcon class="tick size-4" strokeWidth={3} />
				{:else}
					<span class="spin"></span>
				{/if}
			</span>
			<span class="text">
				<b>{t(key(item.key))}</b>
				<small>
					{t(key(`${item.key}.${item.status}`), {
						need: item.need ?? 0,
						have: item.have ?? 0
					})}
				</small>
				{#if item.status === 'fail'}
					<small class="fix">{t(key(`${item.key}.fix`))}</small>
				{/if}
			</span>
		</li>
	{/each}
</ul>

<style>
	.check {
		display: flex;
		flex-direction: column;
		margin-top: 8px;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 56px;
		border-bottom: 1px solid var(--border);
		padding-block: 8px;
	}
	.row:last-child {
		border-bottom: 0;
	}
	.box {
		display: grid;
		place-items: center;
		flex: none;
		width: 26px;
		height: 26px;
		border-radius: 50%;
		border: 2px solid var(--border);
		transition:
			background-color 0.2s,
			border-color 0.2s;
	}
	[data-status='pass'] .box {
		background: var(--success);
		border-color: var(--success);
		color: #04130c;
	}
	[data-status='fail'] .box {
		background: var(--danger);
		border-color: var(--danger);
		color: #fff;
	}
	.text {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	small {
		color: var(--text-muted);
		font-size: 13px;
		line-height: 18px;
	}
	.fix {
		color: var(--text);
	}
	.spin {
		width: 14px;
		height: 14px;
		border-radius: 50%;
		border: 2px solid var(--primary, currentColor);
		border-top-color: transparent;
		animation: rot 0.8s linear infinite;
	}
	[data-status='pass'] :global(.tick),
	[data-status='fail'] :global(.tick) {
		animation: pop 0.28s cubic-bezier(0.2, 0.8, 0.2, 1) both;
		animation-delay: calc(var(--i) * 220ms);
	}
	[data-status='pass'] .text,
	[data-status='fail'] .text {
		animation: rise 0.3s ease-out both;
		animation-delay: calc(var(--i) * 220ms);
	}
	@keyframes rot {
		to {
			transform: rotate(360deg);
		}
	}
	@keyframes pop {
		from {
			transform: scale(0.3);
			opacity: 0;
		}
		to {
			transform: scale(1);
			opacity: 1;
		}
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translateY(4px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spin {
			animation: none;
		}
		[data-status] :global(.tick),
		[data-status] .text {
			animation: none;
		}
	}
</style>
