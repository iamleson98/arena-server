<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { previewLink } from '#lib/features/admin/sponsors/punycode.js';
	import { TIER_KEYS, windowToField } from '#lib/features/admin/sponsors/model.js';
	import { formatMoney } from '#lib/features/format.js';
	import { useI18n } from '#lib/i18n/index.js';
	import {
		BLURB_MAX,
		LOGO_MAX_BYTES,
		SPONSOR_CURRENCIES,
		SPONSOR_TIERS,
		amountToInput,
		parseAmountInput,
		sponsorFormSchema,
		type SponsorCurrency,
		type SponsorFormValues
	} from '#lib/schemas/admin-sponsors.js';
	import type { AdminSponsor } from '#lib/server/sponsors/service.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiDateTimePicker } from '#lib/sui/date/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiInput, SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSelect } from '#lib/sui/select/index.js';
	import { SuiSwitch } from '#lib/sui/switch/index.js';
	import SponsorPreview from './SponsorPreview.svelte';

	export type SavedLogo = { ext: string; width: number; height: number };

	let {
		sponsor = null,
		actionName,
		onsaved
	}: {
		/** The sponsor being edited; null for a new one. */
		sponsor?: AdminSponsor | null;
		/** `save` (edit) or `default` (create) as the action is called in its route. */
		actionName: string;
		onsaved?: (result: { logo: SavedLogo | null }) => void;
	} = $props();
	const { t, locale } = useI18n();

	const initial = (): SponsorFormValues => ({
		name: sponsor?.name ?? '',
		tier: sponsor?.tier ?? 'silver',
		linkUrl: sponsor?.linkUrl ?? 'https://',
		blurbVi: sponsor?.blurbVi ?? '',
		blurbEn: sponsor?.blurbEn ?? '',
		amount: sponsor ? amountToInput(sponsor.amount, sponsor.currency) : '',
		currency: sponsor?.currency ?? 'VND',
		showAmount: sponsor?.showAmount ?? false,
		active: sponsor?.active ?? true,
		startsAt: windowToField(sponsor?.startsAt),
		endsAt: windowToField(sponsor?.endsAt)
	});

	const form = createSuiForm(
		sponsorFormSchema({
			name: t('admin.sponsors.err.name'),
			link: t('admin.sponsors.err.not_a_url'),
			blurb: t('admin.sponsors.err.blurb'),
			amount: t('admin.sponsors.err.amount'),
			amountRequired: t('admin.sponsors.err.amount_required'),
			window: t('admin.sponsors.err.window'),
			windowOrder: t('admin.sponsors.err.window_order')
		}),
		// the values are read once: the form owns them from here on
		{ initialValues: initial() }
	);

	const tierItems = SPONSOR_TIERS.map((tier) => ({ value: tier, label: t(TIER_KEYS[tier]) }));
	const currencyItems = SPONSOR_CURRENCIES.map((value) => ({ value, label: value }));

	const currency = $derived((form.fields.currency.value ?? 'VND') as SponsorCurrency);
	const amountText = $derived(form.fields.amount.value ?? '');
	const amount = $derived(parseAmountInput(amountText, currency));
	const hasAmount = $derived(amount.ok && amount.minor !== null);
	const link = $derived(previewLink(form.fields.linkUrl.value ?? ''));

	// "show amount publicly" only makes sense with an amount: without one it is off and locked
	$effect(() => {
		if (!hasAmount && form.fields.showAmount.value) form.fields.showAmount.value = false;
	});

	// the logo: a native file input (sui has none), checked and previewed in the browser
	let chosenUrl = $state<string | null>(null);
	let chosenName = $state('');
	let logoError = $state('');
	function chooseLogo(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		chosenUrl = null;
		chosenName = '';
		logoError = '';
		const file = input.files?.[0];
		if (!file) return;
		if (file.size > LOGO_MAX_BYTES) {
			logoError = t('admin.sponsors.logo.err.too_large');
			input.value = '';
			return;
		}
		// a data: URL, not a blob: URL: the page's CSP lets images come from itself and data: only
		const reader = new FileReader();
		reader.onload = () => {
			if (input.files?.[0] === file && typeof reader.result === 'string') {
				chosenUrl = reader.result;
				chosenName = file.name;
			}
		};
		reader.readAsDataURL(file);
	}

	const storedUrl = $derived(
		sponsor?.logo ? `/media/sponsors/${sponsor.logo.hash}.${sponsor.logo.ext}` : null
	);

	const preview = $derived({
		name: form.fields.name.value ?? '',
		tier: (form.fields.tier.value ?? 'silver') as (typeof SPONSOR_TIERS)[number],
		blurbVi: form.fields.blurbVi.value ?? '',
		blurbEn: form.fields.blurbEn.value ?? '',
		logoUrl: chosenUrl ?? storedUrl,
		amountMinor: amount.ok ? amount.minor : null,
		currency,
		showAmount: form.fields.showAmount.value === true
	});

	let fileInput = $state<HTMLInputElement | null>(null);
</script>

<div class="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
	<SuiForm
		{form}
		method="POST"
		action={actionUrl(actionName, locale)}
		enctype="multipart/form-data"
		showFormErrors
		formErrorTitle={t('admin.ui.problem')}
		class="grid gap-4"
		{@attach suiEnhance(form, adminEnhance, {
			onsuccess: onlySuccess((result) => {
				const data = result.data as { logo?: SavedLogo | null } | undefined;
				if (fileInput) fileInput.value = '';
				chosenUrl = null;
				chosenName = '';
				onsaved?.({ logo: data?.logo ?? null });
			})
		})}
	>
		<SuiInput
			field={form.fields.name}
			label={t('admin.sponsors.f.name')}
			maxlength={80}
			required
			autocomplete="off"
		/>
		<SuiSelect
			field={form.fields.tier}
			label={t('admin.sponsors.f.tier')}
			items={tierItems}
			required
		/>

		<div class="grid gap-1.5">
			<SuiInput
				field={form.fields.linkUrl}
				label={t('admin.sponsors.f.link')}
				subText={t('admin.sponsors.f.linkHint')}
				type="url"
				inputmode="url"
				autocomplete="off"
				autocapitalize="off"
				required
			/>
			{#if link.ok}
				<p class="text-text-muted text-sm" data-testid="link-host">
					{t('admin.sponsors.f.linkHost')}: <b class="text-text">{link.displayHost}</b>
				</p>
				{#if link.idn}
					<p class="text-warn text-sm" role="status" data-testid="link-idn">
						{t('admin.sponsors.f.linkIdn', { ascii: link.host })}
					</p>
				{/if}
			{/if}
		</div>

		<div class="grid gap-1">
			<SuiTextarea
				field={form.fields.blurbVi}
				label={t('admin.sponsors.f.blurbVi')}
				rows={2}
				maxlength={BLURB_MAX + 40}
			/>
			<p class="text-text-muted text-right text-xs tabular-nums" aria-live="off">
				{(form.fields.blurbVi.value ?? '').length}/{BLURB_MAX}
			</p>
		</div>
		<div class="grid gap-1">
			<SuiTextarea
				field={form.fields.blurbEn}
				label={t('admin.sponsors.f.blurbEn')}
				rows={2}
				maxlength={BLURB_MAX + 40}
			/>
			<p class="text-text-muted text-right text-xs tabular-nums" aria-live="off">
				{(form.fields.blurbEn.value ?? '').length}/{BLURB_MAX}
			</p>
		</div>

		<fieldset class="grid gap-2">
			<legend class="text-text mb-1 text-sm font-medium">{t('admin.sponsors.f.logo')}</legend>
			<div class="flex flex-wrap items-center gap-3">
				{#if chosenUrl ?? storedUrl}
					<span class="s-plate" style="width:96px;height:56px">
						<img
							src={chosenUrl ?? storedUrl}
							alt=""
							class="size-full object-contain p-1"
							data-testid="logo-preview"
						/>
					</span>
				{/if}
				<input
					bind:this={fileInput}
					type="file"
					name="logo"
					accept="image/png,image/jpeg,image/webp"
					class="text-text-muted file:bg-surface-2 file:text-text file:mr-3 file:min-h-11 file:rounded-xl file:border-0 file:px-4 file:font-semibold text-sm"
					aria-label={t('admin.sponsors.f.logo')}
					aria-describedby="logo-help"
					onchange={chooseLogo}
					data-testid="logo-input"
				/>
			</div>
			<p id="logo-help" class="text-text-muted text-xs">{t('admin.sponsors.f.logoHint')}</p>
			{#if chosenName}<p class="text-text-muted text-xs">
					{t('admin.sponsors.f.logoChosen', { name: chosenName })}
				</p>{/if}
			{#if logoError}<p class="text-danger text-sm" role="alert">{logoError}</p>{/if}
		</fieldset>

		<fieldset class="grid gap-3">
			<legend class="text-text mb-1 text-sm font-medium"
				>{t('admin.sponsors.f.amountGroup')}</legend
			>
			<div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
				<SuiInput
					field={form.fields.amount}
					label={t('admin.sponsors.f.amount')}
					inputmode="decimal"
					autocomplete="off"
					subText={amount.ok && amount.minor !== null
						? formatMoney(amount.minor, currency, locale)
						: undefined}
				/>
				<SuiSelect
					field={form.fields.currency}
					label={t('admin.sponsors.f.currency')}
					items={currencyItems}
				/>
			</div>
			<SuiSwitch
				field={form.fields.showAmount}
				label={t('admin.sponsors.f.showAmount')}
				subText={t('admin.sponsors.f.showAmountHint')}
				disabled={!hasAmount}
			/>
		</fieldset>

		<div class="grid gap-3 sm:grid-cols-2">
			<SuiDateTimePicker
				field={form.fields.startsAt}
				label={t('admin.sponsors.f.startsAt')}
				subText={t('admin.sponsors.f.zone')}
				locale={locale === 'vi' ? 'vi-VN' : 'en-US'}
				step={15}
				clearable
			/>
			<SuiDateTimePicker
				field={form.fields.endsAt}
				label={t('admin.sponsors.f.endsAt')}
				subText={t('admin.sponsors.f.zone')}
				locale={locale === 'vi' ? 'vi-VN' : 'en-US'}
				step={15}
				clearable
			/>
		</div>

		<SuiSwitch
			field={form.fields.active}
			label={t('admin.sponsors.f.active')}
			subText={t('admin.sponsors.f.activeHint')}
		/>

		<div>
			<SuiButton type="submit" loading={form.isSubmitting} data-testid="save-sponsor">
				{sponsor ? t('admin.ui.save') : t('admin.sponsors.create')}
			</SuiButton>
		</div>
	</SuiForm>

	<div class="lg:sticky lg:top-20 lg:self-start">
		<SponsorPreview input={preview} />
	</div>
</div>
