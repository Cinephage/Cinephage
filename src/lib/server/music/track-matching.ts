/**
 * Matching an audio file to a track it was downloaded for.
 *
 * Kept apart from the importer because it is the only part with real branching,
 * and because it is the part that can be tested without a filesystem or a tag
 * reader. Three signals, strongest first: the tag's disc+track pair, the track
 * number in the file name, the title. A file that matches nothing is still a
 * file of the album - bonus tracks and skits exist - so it is kept with no track
 * link rather than dropped.
 */

import { normalizeMusicName } from './audio-folder.js';

export interface TrackRef {
	id: string;
	/** Null when MusicBrainz had no position; treated as disc 1, position 0. */
	discNumber: number | null;
	trackNumber: number | null;
	title: string;
}

export interface AudioFileRef {
	/** Disc number from tags, 1 when the file says nothing. */
	discNumber: number | null;
	/** Track number from tags, null when absent. */
	trackNumber: number | null;
	/** Title from tags, null when absent. */
	title: string | null;
	/** File name without its directory, used when tags are missing. */
	fileName: string;
	/** The file is named after the download, so a number in it is no track number. */
	releaseNamed?: boolean;
}

/** Common normalisation: case, accents-free-ish punctuation, leading zeros gone. */
export function normalizeForMatch(value: string): string {
	return value
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

/**
 * A barcode as the thing printed on the sleeve, not its encoding - UPC-12 and
 * EAN-13 are the same number once the EAN's leading zero is dropped, and
 * MusicBrainz and Deezer don't always agree on separators. Digits only, no
 * leading zeros; `null` once that leaves nothing (an empty/absent barcode
 * must never compare equal to another album's empty one).
 */
export function normalizeBarcode(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const digits = raw.replace(/\D/g, '').replace(/^0+/, '');
	return digits || null;
}

/**
 * Wording that decorates an edition without changing the work. Stripped before
 * comparing, so "Hey Jude (Remastered 2015)" still matches "Hey Jude" while
 * "Discovery Remixed" does not match "Discovery".
 */
const DECORATIONS =
	/\b(remaster(ed)?|deluxe|expanded|edition|explicit|anniversary|bonus|version)\b/g;
/** "Remastered 2015" and "2015 Remaster": the year belongs to the decoration, not the title. */
const DECORATED_YEAR =
	/\b(?:(?:19|20)\d{2}\s+)?(?:remaster(?:ed)?|version)\s+(?:(?:19|20)\d{2})?\b/g;

/**
 * A title reduced to the work it names: no edition tag, no upload noise.
 *
 * Two places need this and they must agree - resolving a playlist track to an
 * album, and deciding which of an album's tracks a "just the songs" import
 * wants. Both go through here so a decorated title cannot match in one and
 * miss in the other.
 */
export function coreTitle(text: string): string {
	return normalizeForMatch(
		// A bracketed tail names the edition or the upload, never the work:
		// "What a Wonderful World (Remastered)" is the same song. Dropping the
		// bracket is also what makes single-version titles resolve at all -
		// "California Dreamin' (Single Version)" left "single" behind.
		text.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
	)
		.replace(DECORATED_YEAR, ' ')
		.replace(DECORATIONS, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

const BRACKETED = /\([^)]*\)|\[[^\]]*\]/g;
const FEATURED = /\b(?:feat|ft|featuring)\b.*/;
const REMASTER = /\b(?:(?:19|20)\d{2} )?remaster(?:ed)?(?: (?:19|20)\d{2})?\b/g;
/** What can be a note beside the title: a bracket, or the end after a dash. */
const NOTE = /\([^)]*\)|\[[^\]]*\]|\s[-\u2010-\u2015]\s[^-\u2010-\u2015([]*$/g;
/** The "pt" of "Pt. 1" and "Pt. II". */
const SHORT_PART = /\bpt(s?) ?(?=\d|[ivx]+\b)/g;

/** A title down to its letters and digits. */
const letters = (text: string) => normalizeMusicName(text).replaceAll(' ', '');

/** The same without guests and edition wording. */
function bareTitle(text: string): string {
	return normalizeMusicName(text)
		.replace(FEATURED, '')
		.replace(REMASTER, '')
		.replace(DECORATIONS, '')
		.replaceAll(' ', '');
}

/**
 * The words of a title in their order, in brackets or not, without a remaster
 * note. Every other note stays: it can name another recording.
 */
function titleWords(text: string): string {
	const song = text.replace(NOTE, (note) =>
		normalizeMusicName(note).replace(REMASTER, '') === '' ? ' ' : note
	);
	return normalizeMusicName(song).replace(SHORT_PART, 'part$1 ');
}

/**
 * Whether two titles say that they are different songs. A file is deleted or
 * kept on the answer, so it has to hold for titles in any script, which
 * `normalizeForMatch` empties, and for two parts told apart in brackets, which
 * `coreTitle` drops. A bracket that only one of them has says nothing: it can
 * be the edition. Nor does a blank title.
 */
export function isAnotherSong(a: string, b: string): boolean {
	// One tagger writes "(Part 1)" and the next ", Part 1".
	if (letters(a) === letters(b)) return false;
	// And the next one ", Pt. 1 (2015 Remaster)".
	const words = titleWords(a);
	if (words && words === titleWords(b)) return false;

	const [first, second] = [a, b].map((title) => {
		const outside = title.replace(BRACKETED, ' ');
		const note = (title.match(BRACKETED) ?? []).map(bareTitle).join('');
		// A song can be called "Anniversary", or have its whole title in brackets.
		return { name: bareTitle(outside) || letters(outside) || note, note };
	});
	const differ = (left: string, right: string) => left !== '' && right !== '' && left !== right;
	return differ(first.name, second.name) || differ(first.note, second.note);
}

/** Whether a title tag names no song: it is blank, or a ripper had no title to write. */
export function isPlaceholderTitle(tag: string | null): boolean {
	return /^(?:(?:(?:audio ?)?track|unknown) ?\d*)?$/.test(normalizeMusicName(tag));
}

/**
 * A credit like "Peso Pluma, Anitta" is two artists; MusicBrainz and Deezer
 * match the whole credit string. Any listed artist matching is enough, because
 * the caller named them as performers.
 *
 * Two places decide "is this the same act" - resolving a playlist entry
 * against a release group, and finding that entry's album on the catalog that
 * is not rate limited. They must agree, or a track is one artist before the
 * lookup and another after it.
 */
export function artistMatches(queryArtists: string[], candidate: string): boolean {
	const candidateCore = coreTitle(candidate);
	if (!candidateCore) return false;
	return queryArtists.some((artist) => {
		const query = coreTitle(artist);
		if (!query) return false;
		return (
			candidateCore === query || candidateCore.includes(query) || query.includes(candidateCore)
		);
	});
}

/** "01 - One More Time.flac" -> { track: 1, title: "One More Time" }. */
export function parseFileName(fileName: string): {
	trackNumber: number | null;
	title: string | null;
} {
	const withoutExtension = fileName.replace(/\.[a-z0-9]{2,5}$/i, '');
	const numbered = /^\s*(\d{1,3})\s*[-._)\s]\s*(.+)$/.exec(withoutExtension);
	if (numbered) {
		return { trackNumber: Number(numbered[1]), title: numbered[2].trim() };
	}
	const bare = /^\s*(\d{1,3})\s+(\D.+)$/.exec(withoutExtension);
	if (bare) {
		return { trackNumber: Number(bare[1]), title: bare[2].trim() };
	}
	return { trackNumber: null, title: withoutExtension.trim() || null };
}

/**
 * Assign files to tracks, one file per track.
 *
 * Pass 1: exact disc+track from tags. Pass 2: track number from the file name or
 * a tag-less file. Pass 3: title equality. Anything left is unmatched.
 */
export function matchFilesToTracks(
	files: AudioFileRef[],
	tracks: TrackRef[]
): { matches: Array<{ file: AudioFileRef; trackId: string }>; unmatched: AudioFileRef[] } {
	const remaining = new Map(tracks.map((track) => [track.id, track]));
	const matches: Array<{ file: AudioFileRef; trackId: string }> = [];
	const unmatched: AudioFileRef[] = [];

	const take = (file: AudioFileRef, predicate: (track: TrackRef) => boolean): boolean => {
		for (const track of remaining.values()) {
			if (predicate(track)) {
				matches.push({ file, trackId: track.id });
				remaining.delete(track.id);
				return true;
			}
		}
		return false;
	};

	const pending: AudioFileRef[] = [];
	for (const file of files) {
		const disc = file.discNumber ?? 1;
		const numbers =
			file.trackNumber ?? (file.releaseNamed ? null : parseFileName(file.fileName).trackNumber);
		if (
			numbers === null ||
			!take(file, (t) => (t.discNumber ?? 1) === disc && t.trackNumber === numbers)
		) {
			pending.push(file);
		}
	}

	const stillPending: AudioFileRef[] = [];
	for (const file of pending) {
		const title = file.title ?? parseFileName(file.fileName).title;
		const normalized = title ? normalizeForMatch(title) : '';
		if (!normalized || !take(file, (t) => normalizeForMatch(t.title) === normalized)) {
			stillPending.push(file);
		}
	}

	unmatched.push(...stillPending);
	return { matches, unmatched };
}
