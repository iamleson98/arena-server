<script lang="ts">
	// A mobile-only bar above the tab bar that appears once the hero's own call to action has
	// scrolled away. It slides with transform and keeps its own view-transition name.
	let { targetId, href, label }: { targetId: string; href: string; label: string } = $props();
	let visible = $state(false);

	$effect(() => {
		const target = document.getElementById(targetId);
		if (!target || typeof IntersectionObserver === 'undefined') return;
		const observer = new IntersectionObserver(([entry]) => {
			visible = entry ? !entry.isIntersecting && entry.boundingClientRect.top < 0 : false;
		});
		observer.observe(target);
		return () => observer.disconnect();
	});
</script>

<div
	class="fixed inset-x-0 z-30 px-4 py-2 md:hidden"
	style="bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px)); view-transition-name: sticky-cta; transform: translateY({visible
		? '0'
		: '160%'}); visibility: {visible
		? 'visible'
		: 'hidden'}; transition: transform .25s var(--ease), visibility 0s {visible
		? '0s'
		: '.25s'}; pointer-events: none"
	aria-hidden={!visible}
>
	<a
		{href}
		tabindex={visible ? 0 : -1}
		class="pointer-events-auto flex min-h-11 w-full items-center justify-center rounded-xl bg-[var(--brand-from)] px-5 font-semibold text-white no-underline shadow-[0_10px_30px_-8px_rgb(37_99_235/0.7)]"
	>
		{label}
	</a>
</div>
