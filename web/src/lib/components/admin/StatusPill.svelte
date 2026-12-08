<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { Tone } from '#lib/features/admin/tone.js';

	// The word always says the state; the colour only supports it.
	let {
		tone = 'muted',
		children,
		testid
	}: { tone?: Tone; children: Snippet; testid?: string } = $props();

	const CLASSES: Record<Tone, string> = {
		ok: 'border-success/40 text-success',
		warn: 'border-warn/50 text-warn',
		bad: 'border-danger/50 text-danger',
		muted: 'border-border text-text-muted'
	};
</script>

<span
	class="inline-flex min-h-6 items-center rounded-full border px-2.5 text-xs font-semibold whitespace-nowrap {CLASSES[
		tone
	]}"
	data-testid={testid}
>
	{@render children()}
</span>
