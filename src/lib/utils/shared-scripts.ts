/**
 * Comparing a name with a release title written in fewer or more scripts.
 *
 * "残夢 Zanmu" is offered as "Artist-Zanmu-FLAC", and trackers put words of their
 * own language around a Latin title. Such words cannot be compared, so they
 * count neither for nor against the release.
 */

const SCRIPTS = [
	/\p{Script=Cyrillic}/gu,
	/\p{Script=Greek}/gu,
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/gu,
	/\p{Script=Hangul}/gu,
	/\p{Script=Arabic}/gu,
	/\p{Script=Hebrew}/gu,
	/\p{Script=Devanagari}/gu,
	/\p{Script=Thai}/gu,
	// Every other script, as one
	/(?![\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Thai}])\p{L}/gu
];
const LATIN_WORD = /\p{Script=Latin}{2}/u;

function without(text: string, scripts: RegExp[]): string {
	return scripts.reduce((rest, script) => rest.replace(script, ' '), text);
}

function missingFrom(text: string): RegExp[] {
	return SCRIPTS.filter((script) => text.search(script) < 0);
}

/** "宇多田ヒカル" cannot be looked for in a text that says "Utada Hikaru". */
export function isWrittenInOtherScript(name: string, text: string): boolean {
	const scripts = SCRIPTS.filter((script) => name.search(script) >= 0);
	return (
		scripts.length > 0 &&
		!LATIN_WORD.test(name) &&
		scripts.every((script) => text.search(script) < 0)
	);
}

const LETTER = /\p{L}/u;
const LATIN = /\p{Script=Latin}/gu;

/**
 * Both names without the words in a script the other lacks, Latin included, or
 * null when that leaves one of them without a word: "Иди и смотри" and
 * "Come and See" cannot be compared.
 */
export function comparableParts(a: string, b: string): [string, string] | null {
	const lacking = (text: string) =>
		LETTER.test(text) && text.search(LATIN) < 0 ? [...missingFrom(text), LATIN] : missingFrom(text);
	const parts: [string, string] = [without(a, lacking(b)), without(b, lacking(a))];
	const dropped = parts[0] !== a || parts[1] !== b;
	return dropped && !parts.every((part) => LETTER.test(part)) ? null : parts;
}

/** Chinese, Japanese and Korean words are often one or two characters long. */
export const DENSE_SCRIPT = /[\p{Script=Han}\p{Script=Hangul}]/u;

/** Long enough to be looked for inside a longer title. */
export function isTelling(name: string): boolean {
	return name.length >= (DENSE_SCRIPT.test(name) ? 2 : 3);
}

/**
 * `[wanted name, release title]` without the words in a script the other lacks.
 * The wanted name stays whole when no Latin word would be left of it: a number
 * alone, such as the year of a concert, names no album.
 */
export function inSharedScripts(wanted: string, release: string): [string, string] {
	const shared = without(wanted, missingFrom(release));
	const name = LATIN_WORD.test(shared) ? shared : wanted;
	return [name, without(release, missingFrom(name))];
}
