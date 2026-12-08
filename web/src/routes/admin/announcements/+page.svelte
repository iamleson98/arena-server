<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import ConfirmAction from '#lib/components/admin/ConfirmAction.svelte';
	import EmptyNote from '#lib/components/admin/EmptyNote.svelte';
	import PageHeader from '#lib/components/admin/PageHeader.svelte';
	import Panel from '#lib/components/admin/Panel.svelte';
	import RefreshButton from '#lib/components/admin/RefreshButton.svelte';
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import { actionUrl, formatIct } from '#lib/features/admin/format.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';
	import { ANNOUNCEMENT_TEXT_MAX, announcementSchema } from '#lib/schemas/admin-announcements.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiDateTimePicker } from '#lib/sui/date/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSwitch } from '#lib/sui/switch/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const { t, locale } = useI18n();

	const form = createSuiForm(
		announcementSchema({
			text: t('admin.ann.err.text'),
			window: t('admin.ann.err.window'),
			windowOrder: t('admin.ann.err.window_order')
		}),
		{ initialValues: { textVi: '', textEn: '', startsAt: '', endsAt: '', sendTeamPm: false } }
	);

	let created = $state<{ teamMessageQueued: boolean } | null>(null);
	const STATE_TONE = { active: 'ok', scheduled: 'warn', ended: 'muted' } as const;
	const active = $derived(data.announcements.filter((a) => a.state !== 'ended'));
	const past = $derived(data.announcements.filter((a) => a.state === 'ended'));
</script>

<svelte:head><title>{t('admin.nav.announcements')} - {t('admin.shell.title')}</title></svelte:head>

{#snippet list(rows: typeof data.announcements)}
	<ul class="divide-border divide-y">
		{#each rows as row (row.id)}
			<li class="grid gap-1.5 py-3 text-sm" data-testid="announcement-row">
				<div class="flex flex-wrap items-center gap-2">
					<StatusPill tone={STATE_TONE[row.state]}>
						{t(`admin.ann.state.${row.state}` as TranslationKey)}
					</StatusPill>
					{#if row.teamPm}<StatusPill tone="muted">{t('admin.ann.teamPm')}</StatusPill
						>{/if}
					<span class="text-text-muted text-xs">
						{formatIct(row.startsAt, locale)} → {row.endsAt === null
							? t('admin.ann.noEnd')
							: formatIct(row.endsAt, locale)}
					</span>
				</div>
				<p class="text-text" lang="vi">{row.textVi}</p>
				<p class="text-text-muted" lang="en">{row.textEn}</p>
				{#if row.state === 'active'}
					<div>
						<ConfirmAction
							action="end"
							triggerLabel={t('admin.ann.end')}
							title={t('admin.ann.endTitle')}
							description={t('admin.ann.endBody')}
							confirmLabel={t('admin.ann.end')}
							fields={{ id: row.id }}
							destructive={false}
							testid="end-announcement"
						/>
					</div>
				{/if}
			</li>
		{/each}
	</ul>
{/snippet}

<PageHeader title={t('admin.nav.announcements')} description={t('admin.ann.intro')}>
	{#snippet actions()}<RefreshButton />{/snippet}
</PageHeader>

<div class="grid grid-cols-[minmax(0,1fr)] gap-4">
	<Panel title={t('admin.ann.create.title')}>
		{#if created}
			<p
				class="text-success mb-3 text-sm font-semibold"
				role="status"
				data-testid="announcement-created"
			>
				{created.teamMessageQueued ? t('admin.ann.created.withPm') : t('admin.ann.created')}
			</p>
		{/if}
		<SuiForm
			{form}
			method="POST"
			action={actionUrl('create', locale)}
			showFormErrors
			formErrorTitle={t('admin.ui.problem')}
			class="grid gap-4"
			{@attach suiEnhance(form, adminEnhance, {
				onsuccess: onlySuccess((result) => {
					created = {
						teamMessageQueued:
							(result.data as { teamMessageQueued?: boolean } | undefined)
								?.teamMessageQueued === true
					};
					form.reset();
				})
			})}
		>
			<div class="grid gap-4 lg:grid-cols-2">
				<div class="grid gap-1">
					<SuiTextarea
						field={form.fields.textVi}
						label={t('admin.ann.f.textVi')}
						rows={3}
						required
					/>
					<p class="text-text-muted text-right text-xs tabular-nums">
						{(form.fields.textVi.value ?? '').length}/{ANNOUNCEMENT_TEXT_MAX}
					</p>
				</div>
				<div class="grid gap-1">
					<SuiTextarea
						field={form.fields.textEn}
						label={t('admin.ann.f.textEn')}
						rows={3}
						required
					/>
					<p class="text-text-muted text-right text-xs tabular-nums">
						{(form.fields.textEn.value ?? '').length}/{ANNOUNCEMENT_TEXT_MAX}
					</p>
				</div>
			</div>
			<div class="grid gap-4 sm:grid-cols-2">
				<SuiDateTimePicker
					field={form.fields.startsAt}
					label={t('admin.ann.f.startsAt')}
					subText={t('admin.ann.f.startsHint')}
					locale={locale === 'vi' ? 'vi-VN' : 'en-US'}
					step={15}
					clearable
				/>
				<SuiDateTimePicker
					field={form.fields.endsAt}
					label={t('admin.ann.f.endsAt')}
					subText={t('admin.ann.f.endsHint')}
					locale={locale === 'vi' ? 'vi-VN' : 'en-US'}
					step={15}
					clearable
				/>
			</div>
			<SuiSwitch
				field={form.fields.sendTeamPm}
				label={t('admin.ann.f.teamPm')}
				subText={data.teamConfigured
					? t('admin.ann.f.teamPmHint')
					: t('admin.ann.f.teamPmOff')}
				disabled={!data.teamConfigured}
			/>
			<div>
				<SuiButton
					type="submit"
					loading={form.isSubmitting}
					data-testid="create-announcement"
				>
					{t('admin.ann.create.button')}
				</SuiButton>
			</div>
		</SuiForm>
	</Panel>

	<Panel title={t('admin.ann.active.title')} testid="announcements-active">
		{#if active.length === 0}
			<EmptyNote text={t('admin.ann.active.empty')} />
		{:else}
			{@render list(active)}
			<p class="text-text-muted mt-2 text-xs">{t('admin.ann.cacheNote')}</p>
		{/if}
	</Panel>

	<Panel title={t('admin.ann.past.title')} testid="announcements-past">
		{#if past.length === 0}
			<EmptyNote text={t('admin.ann.past.empty')} />
		{:else}
			{@render list(past)}
		{/if}
	</Panel>
</div>
