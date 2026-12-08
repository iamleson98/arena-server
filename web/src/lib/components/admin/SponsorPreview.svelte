<script lang="ts">
	import SponsorBlock from '#lib/components/site/SponsorBlock.svelte';
	import { previewSponsors, type PreviewInput } from '#lib/features/admin/sponsors/model.js';
	import { useI18n } from '#lib/i18n/index.js';

	/**
	 * The public sponsor block for the sponsor being edited, in the page's language: the very
	 * component the home page uses, fed one sponsor with the shape `/api/sponsors` gives (an amount
	 * only when "show amount publicly" is on). Its link goes nowhere.
	 */
	let { input }: { input: PreviewInput } = $props();
	const { t } = useI18n();
	const sponsors = $derived(previewSponsors(input));
</script>

<div
	class="bg-bg border-border rounded-(--radius-card) border p-4"
	style="background: var(--bg)"
	data-testid="sponsor-preview"
	inert
>
	<p class="text-text-muted mb-3 text-xs font-bold tracking-wider uppercase">
		{t('admin.sponsors.preview.title')}
	</p>
	<SponsorBlock {sponsors} />
</div>
