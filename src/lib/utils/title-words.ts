/**
 * The words of a title or a name, for comparing names in any script.
 *
 * Of Latin names only a-z and 0-9 count: accented letters and symbols end a
 * word. Letters and digits of every other script count as well, or a Cyrillic
 * or Japanese title would have no words and equal every other such title.
 */

/** Spacing letters such as the Hawaiian okina are punctuation of Latin names. */
const WORD = /(?:[a-z0-9]|(?!\p{Script=Latin}|[\u02b0-\u02ff])[\p{L}\p{Nd}]\p{M}*)+/gu;
const NOT_ASCII = /[^a-z0-9]/;

/**
 * One spelling for text of other scripts: composed or decomposed, half or full
 * width, and the Russian "ё" that is mostly written "е".
 */
function foldOtherScripts(word: string): string {
	return word
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.normalize('NFC')
		.toLowerCase();
}

export function titleWords(text: string): string[] {
	const words = text.toLowerCase().match(WORD) ?? [];
	return words.map((word) => (NOT_ASCII.test(word) ? foldOtherScripts(word) : word));
}

/** `titleWords` with accented Latin letters read as plain ones: "Café" is "cafe". */
export function foldedTitleWords(text: string): string[] {
	const folded = text
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		// "™" and "№" unfold into capitals, which are no words of the title.
		.replace(/[A-Z]/g, ' ');
	return titleWords(folded);
}
