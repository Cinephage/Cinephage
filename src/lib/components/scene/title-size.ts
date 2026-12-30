/** Scripts the condensed heading font does not have: the letters of the fallback font are wide. */
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NARROW = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Common}]/u;

function width(text: string): number {
	let total = 0;
	for (const letter of text) total += WIDE.test(letter) ? 2.2 : NARROW.test(letter) ? 1 : 1.3;
	return total;
}

/**
 * How large the title of a page can be: a short one fills the space, a long one
 * must not push the rest off the screen. `longestWord` lets the style shrink a
 * word that would not fit in a narrow column.
 */
export function titleSize(title: string): { rem: number; longestWord: number } {
	const total = width(title);
	const rem = total <= 18 ? 5 : total <= 32 ? 4.1 : total <= 52 ? 3.2 : 2.5;
	const longestWord = Math.max(
		1,
		// Chinese, Japanese and Korean lines can break inside a word.
		...title
			.split(/[\s-]+/u)
			.map((word) => (WIDE.test(word) ? Math.min(width(word), 9) : width(word)))
	);
	return { rem, longestWord };
}
