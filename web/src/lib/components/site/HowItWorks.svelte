<script lang="ts">
	import LogInIcon from '@lucide/svelte/icons/log-in';
	import SwordsIcon from '@lucide/svelte/icons/swords';
	import UsersIcon from '@lucide/svelte/icons/users';
	import { useI18n } from '#lib/i18n/index.js';

	const { t } = useI18n();
	const steps = [
		{ icon: LogInIcon, title: 'site.how.1.title', body: 'site.how.1.body' },
		{ icon: UsersIcon, title: 'site.how.2.title', body: 'site.how.2.body' },
		{ icon: SwordsIcon, title: 'site.how.3.title', body: 'site.how.3.body' }
	] as const;
</script>

<ol class="divide-border divide-y">
	{#each steps as step (step.title)}
		<li class="flex gap-3.5 py-3">
			<span
				class="grid size-11 flex-none place-items-center rounded-[0.875rem] text-white"
				style="background: linear-gradient(135deg, var(--brand-from), var(--brand-to))"
			>
				<step.icon class="size-5" aria-hidden="true" />
			</span>
			<div>
				<b class="text-text block font-semibold">{t(step.title)}</b>
				<p class="text-text-muted text-sm leading-5">{t(step.body)}</p>
			</div>
		</li>
	{/each}
</ol>
