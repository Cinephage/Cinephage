/** The upright Latin faces: the interface font and the display font of the big titles. */
const FIRST_FONTS = /-latin-wght-normal\.[^/]*woff2$/;

/**
 * What the page asks for before its style sheet is read. Scripts are left out, and so are the
 * fonts of the other alphabets and the italics: the browser fetches those when a text needs them.
 */
export function shouldPreload({ type, path }: { type: string; path: string }): boolean {
	if (type === 'js') return false;
	if (type === 'font') return FIRST_FONTS.test(path);
	return true;
}
