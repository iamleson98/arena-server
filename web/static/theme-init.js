// Blocking, external script (inline script is forbidden by the CSP). Runs before first paint
// and applies the stored theme; the markup defaults to dark. Key matches lib/theme.svelte.ts.
(function () {
	try {
		var stored = localStorage.getItem('arena-theme');
		if (stored === 'light' || stored === 'dark') {
			var root = document.documentElement;
			root.setAttribute('data-theme', stored);
			root.classList.toggle('dark', stored === 'dark');
		}
	} catch {
		// storage blocked: the default theme stays
	}
})();
