<script lang="ts">
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import RefreshButton from '#lib/components/admin/RefreshButton.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import { tokenState } from '#lib/features/admin/dashboard/model.js';
	import { formatIct } from '#lib/features/admin/format.js';
	import { formatBytes } from '#lib/features/admin/settings/model.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const { t, locale } = useI18n();
	const token = $derived(tokenState(data.organizerToken));
	const gate = $derived(data.gate);
</script>

<svelte:head><title>{t('admin.nav.settings')} - {t('admin.shell.title')}</title></svelte:head>

<PageHeader title={t('admin.nav.settings')} description={t('admin.settings.intro')}>
	{#snippet actions()}<RefreshButton />{/snippet}
</PageHeader>

<Panel testid="settings-list">
	<dl class="grid grid-cols-1 gap-x-8 gap-y-4 text-sm sm:grid-cols-[14rem_1fr]">
		<dt class="text-text-muted">{t('admin.settings.environment')}</dt>
		<dd>
			<StatusPill tone={data.environment === 'production' ? 'ok' : 'warn'} testid="env">
				{t(
					data.environment === 'production'
						? 'admin.settings.env.production'
						: 'admin.settings.env.development'
				)}
			</StatusPill>
		</dd>

		<dt class="text-text-muted">{t('admin.settings.stepUp')}</dt>
		<dd data-testid="stepup-minutes">
			{data.stepUpMinutes === null
				? t('admin.settings.invalid')
				: t('admin.unit.m', { n: data.stepUpMinutes })}
		</dd>

		<dt class="text-text-muted">{t('admin.settings.gate')}</dt>
		<dd class="grid justify-items-start gap-1" data-testid="gate">
			{#if gate.mode === 'on'}
				<StatusPill tone="ok">{t('admin.settings.gate.on')}</StatusPill>
				{#if gate.serviceTokens}<span class="text-warn text-xs"
						>{t('admin.settings.gate.serviceTokens')}</span
					>{/if}
			{:else if gate.mode === 'off' && gate.reason === 'temporary'}
				<StatusPill tone="bad"
					>{t('admin.settings.gate.window', {
						time: formatIct(gate.until, locale)
					})}</StatusPill
				>
				<span class="text-text-muted text-xs">{t('admin.settings.gate.windowHint')}</span>
			{:else if gate.mode === 'off'}
				<StatusPill tone="warn">
					{t(
						gate.reason === 'explicit'
							? 'admin.settings.gate.offExplicit'
							: 'admin.settings.gate.offDev'
					)}
				</StatusPill>
			{:else}
				<StatusPill tone="bad">{t('admin.settings.invalid')}</StatusPill>
			{/if}
		</dd>

		<dt class="text-text-muted">{t('admin.settings.token')}</dt>
		<dd><StatusPill tone={token.tone}>{t(token.label)}</StatusPill></dd>

		<dt class="text-text-muted">{t('admin.settings.sync')}</dt>
		<dd class="grid justify-items-start gap-1">
			<StatusPill tone={data.syncEnabled ? 'ok' : 'muted'}>
				{t(data.syncEnabled ? 'admin.settings.enabled' : 'admin.settings.disabled')}
			</StatusPill>
			<span class="text-text-muted text-xs">{data.syncMessage}</span>
		</dd>

		<dt class="text-text-muted">{t('admin.settings.media')}</dt>
		<dd>
			<StatusPill tone={data.mediaWritable ? 'ok' : 'bad'} testid="media">
				{t(data.mediaWritable ? 'admin.settings.media.ok' : 'admin.settings.media.no')}
			</StatusPill>
		</dd>

		<dt class="text-text-muted">{t('admin.settings.db')}</dt>
		<dd class="tabular-nums" data-testid="db-size">{formatBytes(data.dbBytes, locale)}</dd>

		<dt class="text-text-muted">{t('admin.settings.version')}</dt>
		<dd class="tabular-nums">{data.version}</dd>
	</dl>
	<p class="text-text-muted mt-5 text-xs">{t('admin.settings.readOnly')}</p>
</Panel>
