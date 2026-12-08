<script lang="ts">
	import { adminEnhance, onlySuccess } from '#lib/admin/adminEnhance.js';
	import Panel from '#lib/components/admin/Panel.svelte';
	import { actionUrl } from '#lib/features/admin/format.js';
	import { schemaMessages } from '#lib/features/admin/seasons/common.js';
	import { useI18n } from '#lib/i18n/index.js';
	import { tieFormSchema } from '#lib/schemas/admin-season.js';
	import type { FinalisePreview } from '#lib/server/standings/index.js';
	import { SuiButton } from '#lib/sui/button/index.js';
	import { SuiForm, createSuiForm, suiEnhance } from '#lib/sui/form/index.js';
	import { SuiTextarea } from '#lib/sui/input/index.js';
	import { SuiSelect } from '#lib/sui/select/index.js';

	// A tie in the top three cannot be settled by the portal. The owner either records the result
	// of a Lichess playoff (the tied players, best first) or declares that the places are shared;
	// either is an audit entry that finalising cites. Nothing is decided by this screen alone.
	let { preview, names }: { preview: FinalisePreview; names: Record<string, string> } = $props();
	const { t, locale } = useI18n();

	const tied = $derived(preview.podium.ties.flatMap((tie) => tie.userIds));
	const name = (id: string) => names[id] ?? id;
	const form = createSuiForm(tieFormSchema(schemaMessages(t)), {
		initialValues: { kind: 'playoff', order: '', note: '' }
	});
	let order = $derived([...tied]);
	$effect(() => {
		form.fields.order.value = order.join(',');
	});
	const move = (index: number, by: -1 | 1) => {
		const next = [...order];
		const target = index + by;
		if (target < 0 || target >= next.length) return;
		[next[index], next[target]] = [next[target]!, next[index]!];
		order = next;
	};
	let saved = $state(false);
</script>

<Panel title={t('adminseason.review.tie.title')} testid="tie">
	<p class="text-text-muted mb-3 max-w-[70ch] text-sm">{t('adminseason.review.tie.intro')}</p>
	{#if preview.decision}
		<p class="bg-surface-2 mb-3 rounded-2xl p-3 text-sm" data-testid="tie-decision">
			{t('adminseason.review.tie.recorded', {
				kind:
					preview.decision.kind === 'playoff'
						? t('adminseason.review.tie.kind.playoff')
						: t('adminseason.review.tie.kind.shared'),
				ref: preview.decision.auditRef
			})}
		</p>
	{/if}
	{#if tied.length === 0}
		<p class="text-text-muted text-sm">{t('adminseason.review.tie.none')}</p>
	{:else}
		<ul class="mb-4 grid gap-1 text-sm" data-testid="tie-groups">
			{#each preview.podium.ties as tie (tie.sharedPlace)}
				<li>
					{t('adminseason.review.tie.group', {
						place: tie.sharedPlace,
						names: tie.userIds.map(name).join(', ')
					})}
				</li>
			{/each}
		</ul>
		<SuiForm
			{form}
			method="POST"
			action={actionUrl('tie', locale)}
			showFormErrors
			formErrorTitle={t('adminseason.form.problem')}
			class="grid gap-4"
			{@attach suiEnhance(form, adminEnhance, {
				onsuccess: onlySuccess(() => {
					saved = true;
					form.fields.note.value = '';
				})
			})}
		>
			<input type="hidden" name="order" value={order.join(',')} />
			<SuiSelect
				field={form.fields.kind}
				label={t('adminseason.review.tie.kind')}
				items={[
					{ value: 'playoff', label: t('adminseason.review.tie.kind.playoff') },
					{ value: 'shared', label: t('adminseason.review.tie.kind.shared') }
				]}
			/>
			{#if form.fields.kind.value === 'playoff'}
				<fieldset>
					<legend class="text-text mb-1 text-sm font-medium"
						>{t('adminseason.review.tie.order')}</legend
					>
					<ol class="grid gap-1.5">
						{#each order as id, index (id)}
							<li
								class="border-border flex items-center gap-2 rounded-xl border px-3 py-1.5 text-sm"
							>
								<span class="text-text-muted w-5 tabular-nums">{index + 1}.</span>
								<span class="text-text min-w-0 flex-1 truncate">{name(id)}</span>
								<SuiButton
									type="button"
									variant="ghost"
									size="sm"
									disabled={index === 0}
									onclick={() => move(index, -1)}
									aria-label={t('adminseason.review.tie.up', { name: name(id) })}
								>
									↑
								</SuiButton>
								<SuiButton
									type="button"
									variant="ghost"
									size="sm"
									disabled={index === order.length - 1}
									onclick={() => move(index, 1)}
									aria-label={t('adminseason.review.tie.down', {
										name: name(id)
									})}
								>
									↓
								</SuiButton>
							</li>
						{/each}
					</ol>
				</fieldset>
			{/if}
			<SuiTextarea
				field={form.fields.note}
				label={t('adminseason.review.tie.note')}
				subText={t('adminseason.review.tie.note.hint')}
				rows={3}
				maxlength={500}
				required
			/>
			<div class="flex flex-wrap items-center gap-3">
				<SuiButton type="submit" loading={form.isSubmitting} data-testid="tie-record">
					{t('adminseason.review.tie.record')}
				</SuiButton>
				{#if saved}<span class="text-success text-sm" role="status"
						>{t('adminseason.review.tie.saved')}</span
					>{/if}
			</div>
		</SuiForm>
	{/if}
</Panel>
