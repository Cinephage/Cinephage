/**
 * Media Title Boundary
 *
 * Finds where the name of the film or series ends inside a release title, so
 * that the tags of the release can be read without the words of the name:
 * "The.Italian.Job.2003.1080p.BluRay.x264-GRP" is not an Italian release, and
 * "Russian.Doll.S01E02.1080p.WEB.H264-GRP" is not a Russian one.
 *
 * The name ends at the first year or season/episode marker. Whole-series and
 * pack wording ("Complete Series") is not such a marker. The whole title is
 * read when there is none, or when a resolution or source token comes first:
 * nothing tells the name from the tags then
 * ("Der.Titel.German.DL.1080p.BluRay.x264-GRP").
 *
 * Tags also stand in front of that point, and are read there when they cannot
 * or hardly can be words of the name: a run of languages directly in front of
 * the year or episode marker, with other release tags between them
 * ("Der.Titel.German.REPACK.2011", "Le.Titre.FRENCH.S01E02"), words such as
 * "TRUEFRENCH" anywhere, and a bracket that holds only tags ("[ITA]").
 */

import { findFirstEpisodeMarker } from './episode.js';
import { languageCodeOf } from './language.js';
import { releaseTagWords } from './releaseTags.js';
import { findFirstResolutionIndex } from './resolution.js';
import { findFirstSourceIndex } from './source.js';

/** A four-digit token that can be a year, with the bracket of "(2019)". */
const YEAR_TOKEN = /\(?\b(?:19|20)\d{2}\b/g;

/**
 * Normalize a release title for consistent parsing
 * - Replace dots, underscores with spaces
 * - Normalize multiple spaces
 * - Trim whitespace
 */
export function normalizeReleaseTitle(title: string): string {
	return (
		title
			// Replace common separators with spaces
			.replace(/[._]/g, ' ')
			// Normalize multiple spaces
			.replace(/\s+/g, ' ')
			// Trim
			.trim()
	);
}

/** Sanity check for a release year (cinema begins ~1888). */
export function isPlausibleYear(year: number): boolean {
	return year >= 1888 && year <= new Date().getFullYear() + 2;
}

/**
 * Index of the first token that can be the release year.
 *
 * The first one, not the one the parser reports as `year` (the last): in
 * "2001 A Space Odyssey 1968" the earlier number only leaves a few words of
 * the name in front of the tags, while a later one ("Movie 1982 German
 * Remastered 2019") would cut real tags off.
 */
function findFirstYear(normalized: string): number | null {
	for (const match of normalized.matchAll(YEAR_TOKEN)) {
		if (isPlausibleYear(parseInt(match[0].replace('(', ''), 10))) {
			return match.index;
		}
	}
	return null;
}

/**
 * Release tags that are no ordinary word, so no film or series name contains
 * them: the French "TRUEFRENCH", "SUBFRENCH", "VOSTFR" and the VF variants of
 * the language table. Not the plain language names, their three-letter codes,
 * "multi" or "latino", which all occur in names.
 */
const RELEASE_ONLY_TAG = /\b(?:truefrench|subfrench|vost[ -]?fr|vfstfr|vf[fqbi2])\b/i;

/** A word of the title, without brackets and the usual joiners of tags. */
const TITLE_WORD = /[^\s()[\]{}+|,/&-]+/g;

/** A group in round or square brackets. */
const BRACKET_GROUP = /\[[^[\]]*\]|\([^()]*\)/g;

/** A subtitle marker; it belongs to the languages around it. */
const SUBTITLE_WORD = /^(?:multi)?(?:subs?|subtitles?|subbed|subtitled|titles)$/i;

/** Words in front of a language word that make it the end of a name ("The Good German"). */
const NAME_BEFORE_TAG = /^(?:good|the)$/i;

/** The words that make "Dual" a language tag, as in the language table. */
const DUAL_CONTEXT = /^(?:audio|lang|language|lat|latino|esp|spa|eng|castellano|subs?)$/i;

/**
 * True when the word is a tag of the language table, or a "Dual" that the word
 * behind it makes one ("Dual Audio", "DUAL ESP-ENG").
 */
function isLanguageWord(word: string, next: string): boolean {
	return languageCodeOf(word) !== undefined || (/^dual$/i.test(word) && DUAL_CONTEXT.test(next));
}

/**
 * Index at which the run of language tags standing directly in front of
 * `end` (the year or episode marker) starts, or null when there is none.
 *
 * "Der.Titel.German.DL.2011", "Il.Titolo.ITA.ENG.2011" and
 * "Le.Titre.FRENCH.S01E02" tag the release there. A name that ends in a
 * language word ("Broken.English.2007") looks the same and is read as tagged;
 * behind "The" or "Good", or with no word in front, the word stays a name.
 */
function findTagRunStart(normalized: string, end: number): number | null {
	const head = normalized.slice(0, end);
	const words = [...head.matchAll(TITLE_WORD)];
	const isReleaseTag = releaseTagWords(head);
	let start: number | null = null;

	// The first word is never taken: a release has a name in front of its tags.
	for (let i = words.length - 1; i > 0; i--) {
		const word = words[i][0];
		const isLanguage = isLanguageWord(word, words[i + 1]?.[0] ?? '');
		if (SUBTITLE_WORD.test(word)) {
			// "SUB ITA" heads a list and stays with it; "German Subbed" does not
			// need the marker to start the run, the language in front does that.
			if (start !== null) start = words[i].index;
			continue;
		} else if (!isLanguage) {
			if (isReleaseTag(word, words[i].index, words[i - 1][0])) continue;
			break;
		}
		if (i > 0 && !NAME_BEFORE_TAG.test(words[i - 1][0])) {
			start = words[i].index;
		}
	}
	return start;
}

/** The bracket groups of `text` that hold nothing but tags. */
function findTagGroups(text: string): string[] {
	return (text.match(BRACKET_GROUP) ?? []).filter((group) => {
		const words = [...group.matchAll(TITLE_WORD)];
		const isReleaseTag = releaseTagWords(group);
		const isLanguage = words.map(([word], i) => isLanguageWord(word, words[i + 1]?.[0] ?? ''));
		return (
			isLanguage.some(Boolean) &&
			words.every(
				({ 0: word, index }, i) =>
					isLanguage[i] ||
					SUBTITLE_WORD.test(word) ||
					isReleaseTag(word, index, words[i - 1]?.[0] ?? '')
			)
		);
	});
}

/**
 * Index at which the media title ends in a normalized release title, or null
 * when the title carries nothing that marks the end of the name.
 */
function findMediaTitleEnd(normalized: string): number | null {
	const year = findFirstYear(normalized);
	const markers = [year, findFirstEpisodeMarker(normalized)].filter(
		(index): index is number => index !== null
	);
	if (markers.length === 0) {
		return null;
	}
	let titleEnd = Math.min(...markers);

	// A year that only turns up behind the quality tokens does not end the
	// name ("Der.Titel.German.DL.1080p.BluRay.x264-GRP.2011"): the tags stand
	// in front of the quality tokens, so the name cannot be told from them.
	const qualityStart = Math.min(
		findFirstResolutionIndex(normalized) ?? Infinity,
		findFirstSourceIndex(normalized) ?? Infinity
	);
	if (qualityStart < titleEnd) {
		return null;
	}

	const releaseTag = normalized.search(RELEASE_ONLY_TAG);
	if (releaseTag >= 0) {
		titleEnd = Math.min(titleEnd, releaseTag);
	}
	return findTagRunStart(normalized, titleEnd) ?? titleEnd;
}

/**
 * The name `stripMediaTitle` takes off the front of a title, normalized; empty
 * when the title is not split.
 */
export function mediaTitleOf(title: string): string {
	const normalized = normalizeReleaseTitle(title);
	return normalized.slice(0, findMediaTitleEnd(normalized) ?? 0);
}

/**
 * The part of a release title where release tags may stand: the normalized
 * title from the end of the media title on, or the whole normalized title
 * when the end of the name cannot be found.
 *
 * Normalizes the same way the parser does, so a caller that only has the raw
 * title gets the answer the parser gets.
 */
export function stripMediaTitle(title: string): string {
	const normalized = normalizeReleaseTitle(title);
	const titleEnd = findMediaTitleEnd(normalized);
	if (titleEnd === null) {
		return normalized;
	}
	// "[ITA] Some Film (2019)": tags of their own, although in front of the name.
	const tagGroups = findTagGroups(normalized.slice(0, titleEnd));
	return [...tagGroups, normalized.slice(titleEnd).trim()].join(' ');
}
