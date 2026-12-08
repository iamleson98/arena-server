<script lang="ts">
	import StatusPill from '#lib/components/admin/StatusPill.svelte';
	import { statusLabel } from '#lib/features/admin/seasons/common.js';
	import type { Tone } from '#lib/features/admin/tone.js';
	import { useI18n, type TranslationKey } from '#lib/i18n/index.js';

	// One status as a word with a tone (the word says it, the colour only supports it).
	let {
		status,
		keys,
		tones = {},
		testid
	}: {
		status: string;
		keys: Record<string, TranslationKey>;
		tones?: Record<string, Tone>;
		testid?: string;
	} = $props();
	const { t } = useI18n();
</script>

<StatusPill tone={tones[status] ?? 'muted'} {testid}>{statusLabel(t, keys, status)}</StatusPill>
