<script lang="ts">
	import { goto } from '$app/navigation';
	import { pageHref } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { SuiSelect } from '#lib/sui/select/index.js';

	// The season a list page is about, plus the page's other filters; a change reloads the page
	// with the new query (a plain navigation, nothing is sent until the admin picks).
	let {
		path,
		seasons,
		seasonId,
		filters = []
	}: {
		path: string;
		seasons: { id: string; name: string }[];
		seasonId: string;
		/** Other query values to keep and the selects that change them. */
		filters?: {
			name: string;
			label: string;
			value: string;
			items: { value: string; label: string }[];
		}[];
	} = $props();
	const { t, locale } = useI18n();

	const go = (changes: Record<string, string>) => {
		const params: Record<string, string> = { season: seasonId };
		for (const f of filters) params[f.name] = f.value;
		void goto(pageHref(path, { ...params, ...changes }, locale));
	};
</script>

<div class="mb-4 flex flex-wrap items-end gap-3" data-testid="filters">
	<div class="min-w-[12rem] flex-1 sm:flex-none">
		<SuiSelect
			label={t('adminseason.filter.season')}
			value={seasonId}
			items={seasons.map((s) => ({ value: s.id, label: s.name }))}
			onSelect={(value) => value && go({ season: value, page: '' })}
		/>
	</div>
	{#each filters as filter (filter.name)}
		<div class="min-w-[10rem] flex-1 sm:flex-none">
			<SuiSelect
				label={filter.label}
				placeholder={t('adminseason.filter.all')}
				value={filter.value}
				items={filter.items}
				onSelect={(value) => go({ [filter.name]: value ?? '', page: '' })}
			/>
		</div>
	{/each}
</div>
