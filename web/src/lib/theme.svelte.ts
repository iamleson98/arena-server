export type Theme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'arena-theme';

/** Applies a theme to the document: `data-theme` for our tokens, `.dark` for sui's variants. */
function apply(theme: Theme): void {
	const root = document.documentElement;
	root.setAttribute('data-theme', theme);
	root.classList.toggle('dark', theme === 'dark');
}

class ThemeStore {
	/** The server renders dark; the real value is read from the document after mount. */
	current = $state<Theme>('dark');

	/** Reads what theme-init.js applied before first paint. */
	sync(): void {
		this.current =
			document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
	}

	toggle(): void {
		this.current = this.current === 'dark' ? 'light' : 'dark';
		apply(this.current);
		try {
			localStorage.setItem(THEME_STORAGE_KEY, this.current);
		} catch {
			// storage blocked: the choice lasts for this visit only
		}
	}
}

export const theme = new ThemeStore();
