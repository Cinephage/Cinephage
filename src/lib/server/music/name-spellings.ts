/**
 * The other ways a release name writes a name with special letters.
 *
 * Only for comparing, and only in addition to the comparison as written: what
 * matched without these spellings still has to match.
 */

/** The most common Latin letters Unicode does not decompose, written plain. */
const PLAIN_LETTERS: Record<string, string> = {
	æ: 'ae',
	œ: 'oe',
	ß: 'ss',
	þ: 'th',
	ø: 'o',
	ł: 'l',
	đ: 'd',
	ð: 'd',
	ħ: 'h',
	ı: 'i'
};

/** How German and Nordic names are often written without their letters. */
const TWO_LETTERS: Record<string, string> = {
	ä: 'ae',
	ö: 'oe',
	ü: 'ue',
	å: 'aa',
	ø: 'oe'
};

/** Lowercase, without accents: "Søren Café" → "soren cafe". Symbols stay. */
export function foldLetters(text: string): string {
	return text
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[æœßþøłđðħı]/g, (letter) => PLAIN_LETTERS[letter]);
}

function twoLetters(text: string): string {
	return foldLetters(
		text
			.toLowerCase()
			.normalize('NFC')
			.replace(/[äöüåø]/g, (letter) => TWO_LETTERS[letter])
	);
}

/**
 * The text with its Latin letters written plain (and in lower case), or null
 * when that is no other spelling. Other scripts stay as they are: taking the
 * marks off them would make other letters, not a second spelling of the name.
 */
export function plainSpelling(text: string): string | null {
	const plain = text.replace(/\p{Script=Latin}\p{M}*/gu, foldLetters);
	return plain.toLowerCase() === text.toLowerCase() ? null : plain;
}

/**
 * The pairs `[wanted name, release title]` to compare: as written, both
 * without accents, and the wanted name in two letters against the release
 * without accents. Only the first when neither side has such a letter.
 */
export function compareSpellings(wanted: string, release: string): Array<[string, string]> {
	const pairs: Array<[string, string]> = [[wanted, release]];
	const plainRelease = foldLetters(release);
	for (const plainWanted of new Set([foldLetters(wanted), twoLetters(wanted)])) {
		if (plainWanted !== wanted.toLowerCase() || plainRelease !== release.toLowerCase()) {
			pairs.push([plainWanted, plainRelease]);
		}
	}
	return pairs;
}
