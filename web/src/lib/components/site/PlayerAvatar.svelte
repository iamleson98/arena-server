<script lang="ts">
	import { avatarGradient, initials } from '#lib/features/format.js';

	// Seeded by the display name (unique without regard to case), never by the user id.
	let { name, size = 40 }: { name: string; size?: number } = $props();
</script>

<span
	class="grid flex-none place-items-center rounded-full font-bold text-white"
	style="width:{size}px;height:{size}px;font-size:{Math.round(
		size * 0.4
	)}px;background:{avatarGradient(name.toLowerCase())}"
	aria-hidden="true">{initials(name)}</span
>
