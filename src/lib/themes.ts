export const themes = [
	'cinephage',
	'cinephage-light',
	'light',
	'dark',
	'cupcake',
	'bumblebee',
	'emerald',
	'corporate',
	'synthwave',
	'retro',
	'cyberpunk',
	'valentine',
	'halloween',
	'garden',
	'forest',
	'aqua',
	'lofi',
	'pastel',
	'fantasy',
	'wireframe',
	'black',
	'luxury',
	'dracula',
	'cmyk',
	'autumn',
	'business',
	'acid',
	'lemonade',
	'night',
	'coffee',
	'winter',
	'dim',
	'nord',
	'sunset',
	'caramellatte',
	'abyss',
	'silk'
] as const;

export type Theme = (typeof themes)[number];

/** For someone who never chose a theme. `static/theme-init.js` names the same two. */
export const defaultTheme = (dark: boolean): Theme => (dark ? 'cinephage' : 'cinephage-light');
