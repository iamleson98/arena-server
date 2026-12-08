<script lang="ts">
	import { avatarGradient, initials } from '#lib/features/format.js';

	let {
		userId,
		username,
		size = 40
	}: { userId: string; username: string; size?: number } = $props();
</script>

<span
	class="grid flex-none place-items-center rounded-full font-bold text-white"
	style="width:{size}px;height:{size}px;font-size:{Math.round(
		size * 0.4
	)}px;background:{avatarGradient(userId)}"
	aria-hidden="true">{initials(username)}</span
>
