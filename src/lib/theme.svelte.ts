import { browser } from '$app/env';
import { defaultTheme, type Theme } from './themes';

const THEME_KEY = 'theme';

class ThemeStore {
	current = $state<Theme>('cinephage');

	constructor() {
		if (browser) {
			let stored: Theme | null = null;
			try {
				stored = localStorage.getItem(THEME_KEY) as Theme | null;
			} catch {
				// Storage blocked (e.g. Firefox ETP / blocked cookies) - use system theme.
			}
			if (stored) {
				this.current = stored;
				this.apply(stored);
			} else {
				this.current = defaultTheme(window.matchMedia('(prefers-color-scheme: dark)').matches);
				this.apply(this.current);
			}
		}
	}

	set(theme: Theme) {
		this.current = theme;
		this.apply(theme);
		if (browser) {
			try {
				localStorage.setItem(THEME_KEY, theme);
			} catch {
				// Storage blocked - theme still applies for this session.
			}
		}
	}

	private apply(theme: Theme) {
		if (browser) {
			document.documentElement.setAttribute('data-theme', theme);
		}
	}
}

export const theme = new ThemeStore();
