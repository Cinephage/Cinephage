/**
 * Release Tags
 *
 * Tells which words of a title are release tags other than languages, for the
 * words that stand between a language tag and the year or episode marker
 * ("German REPACK 2011", "FRENCH DTS-HD MA 2019"). Audio, HDR, codec, edition
 * and flags come from the parser's own tables. Source and resolution are not
 * listed: in front of the year they already make the whole title be read.
 */

import { AUDIO_TAG_PATTERNS } from './audio.js';
import { CODEC_TAG_PATTERNS } from './codec.js';
import { EDITION_PATTERNS, FLAG_PATTERNS } from './edition.js';

const TABLE_PATTERNS: RegExp[] = [
	...AUDIO_TAG_PATTERNS,
	...CODEC_TAG_PATTERNS,
	...EDITION_PATTERNS.map(({ pattern }) => pattern),
	...Object.values(FLAG_PATTERNS)
].map((pattern) => new RegExp(pattern.source, `${pattern.flags}g`));

/**
 * Words of release names that the tables lack: dubbing qualifiers, the word
 * between two languages, audio spellings, edition and release flags, disc and
 * broadcast formats and scene notes.
 */
const OTHER_TAG_WORDS = new RegExp(
	'^(?:' +
		'dl|ml|ld|md|lat|dubbed|dub|line|and|und|audio|lang|language|' +
		'ac3d|ac3md|eac3d|dtsd|dtshd|dd|hd|' +
		'complete|uncut|edition|cut|collection|special|ultimate|dc|internal|limited|rerip|retail|readnfo|synced|subforced|final|ad|2in1|' +
		'pal|ntsc|dvd|hddvd|hdlight|r5|satrip|uhdbd|webmux' +
		')$',
	'i'
);

/** The channel layout written without a dot behind "DD+" ("DD+51"). */
const GLUED_CHANNELS = /^[2567][01]$/;

/**
 * A test for the words of `text`: is the word at `index` part of a release
 * tag? `previous` is the word in front of it.
 */
export function releaseTagWords(
	text: string
): (word: string, index: number, previous: string) => boolean {
	const tagged = new Array<boolean>(text.length).fill(false);
	for (const pattern of TABLE_PATTERNS) {
		for (const match of text.matchAll(pattern)) {
			tagged.fill(true, match.index, match.index + match[0].length);
		}
	}
	return (word, index, previous) => {
		if (OTHER_TAG_WORDS.test(word)) return true;
		if (GLUED_CHANNELS.test(word) && /^ddp?$/i.test(previous)) return true;
		// Digits glued onto a tag belong to it ("DD51", "DDP51").
		const rest = tagged.slice(index, index + word.length).indexOf(false);
		return rest === -1 || (rest > 0 && /^\d+$/.test(word.slice(rest)));
	};
}
