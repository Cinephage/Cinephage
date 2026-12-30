/**
 * Taking a release for one album, unattended.
 *
 * Extracted from the artist sweep so the album row, the album page and a
 * discography search all apply the same guard. Album search ranks by artist,
 * so a blind "best release" takes whatever else that artist released - the
 * function refuses any release whose title does not carry the album's title
 * tokens. Interactive search may still list those rows; automation may not.
 */

import type { GrabReason } from '#lib/types/grab-reason.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { AlbumSummary } from '#lib/server/music/MusicAlbumService.js';
import { recordRejectedMusicReleases } from './music-reports.js';
import { musicGrabService } from '#lib/server/music/MusicGrabService.js';
import { musicSearchService } from '#lib/server/music/MusicSearchService.js';
import { compareSpellings, foldLetters } from '#lib/server/music/name-spellings.js';
import { isMusicUpgrade } from '#lib/server/music/album-quality.js';
import type { MusicReleaseCandidate } from '#lib/server/music/MusicSearchService.js';
import { titleWords } from '#lib/utils/title-words.js';
import {
	DENSE_SCRIPT,
	inSharedScripts,
	isWrittenInOtherScript
} from '#lib/utils/shared-scripts.js';

const logger = createChildLogger({ module: 'MusicAutoSearch', logDomain: 'system' });

export interface AlbumAutoSearchResult {
	albumId: string;
	title: string;
	grabbed: boolean;
	release?: string;
	size?: number | null;
	/** Candidates the release search returned, for the Searches tab. */
	releasesFound?: number;
	error?: string;
	/** `no-results` is a normal empty search; `error` is a failed run. */
	errorKind?: 'no-results' | 'error';
}

/** The words long enough to tell a name; release titles are punctuation soup. */
function nameWords(text: string, minLength: number): string[] {
	return titleWords(text).filter((word) => word.length >= minLength || DENSE_SCRIPT.test(word));
}

/**
 * The check on both titles as written: every meaningful album-title token, and
 * one longer word of the artist's name if it has any. A script that only one
 * side uses is left out.
 */
function matchesAsWritten(albumTitle: string, releaseTitle: string, artistName?: string): boolean {
	const [album, release] = inSharedScripts(albumTitle, releaseTitle);
	const tokens = nameWords(album, 2);
	if (tokens.length === 0) return false;
	const albumWords = new Set(titleWords(release));
	if (!tokens.every((token) => albumWords.has(token))) return false;
	if (artistName && !isWrittenInOtherScript(artistName, releaseTitle)) {
		const [artist, credits] = inSharedScripts(artistName, releaseTitle);
		const artistTokens = nameWords(artist, 3);
		const words = new Set(titleWords(credits));
		if (artistTokens.length > 0 && !artistTokens.some((token) => words.has(token))) return false;
	}
	return true;
}

/** Whole words in any script, accents aside, so that no name is cut at its special letters. */
function wholeWords(text: string): string[] {
	return (
		foldLetters(text)
			.normalize('NFC')
			.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
	);
}

/** The words of Latin letters and digits in the text without its accents. */
function latinWords(text: string): string[] {
	return foldLetters(text).match(/[a-z0-9]+/g) ?? [];
}

/**
 * The check in the other spellings. A new spelling can make another act's
 * release look right, so it takes every word of the artist's name.
 */
function matchesOtherSpelling(
	albumTitle: string,
	releaseTitle: string,
	artistName: string
): boolean {
	// The other spellings are of Latin letters: a name or title without any has none.
	if (latinWords(artistName).length === 0) return false;
	const artists = compareSpellings(artistName, releaseTitle).map(([spelling]) =>
		wholeWords(spelling).filter((word) => word !== 'the' && word !== 'and')
	);
	// One or two letters are a common word somewhere, so finding them proves nothing.
	// The first spelling is the name without its accents.
	if (artists[0].join('').length < 3) return false;

	const release = wholeWords(releaseTitle);
	return compareSpellings(albumTitle, releaseTitle).some(([spelling]) => {
		if (!latinWords(spelling).some((word) => word.length >= 2)) return false;
		// A single digit tells one volume from another, and a single Chinese or Korean
		// character is a word.
		const album = wholeWords(spelling).filter(
			(word) => word.length >= 2 || /\p{N}/u.test(word) || DENSE_SCRIPT.test(word)
		);
		if (!album.every((word) => release.includes(word))) return false;
		// A word that names the album does not also name the artist.
		const rest = [...release];
		for (const word of album) {
			const at = rest.indexOf(word);
			if (at >= 0) rest.splice(at, 1);
		}
		return artists.some((words) => words.every((word) => rest.includes(word)));
	});
}

/** True when the release title carries this album, as written or in another spelling. */
export function releaseMatchesAlbum(
	albumTitle: string,
	releaseTitle: string,
	artistName?: string
): boolean {
	if (matchesAsWritten(albumTitle, releaseTitle, artistName)) return true;
	if (!artistName) return false;
	return matchesOtherSpelling(albumTitle, releaseTitle, artistName);
}

/**
 * Search the indexers for one album and grab its best accepted release.
 *
 * Soulseek is the second pass, not the first: it answers with a peer's files
 * rather than a release, it spends the network's scarcest resource to ask, and
 * a tracker release is still the better copy when one exists. Only when the
 * trackers leave nothing worth taking is the network worth asking.
 *
 * `betterThanTier` looks for an upgrade: only a release above that rung will do,
 * and Soulseek is not asked, since the album already plays.
 */
export async function autoSearchAlbum(
	album: Pick<AlbumSummary, 'id' | 'title' | 'artistName'>,
	options: { betterThanTier?: number; grabReason?: GrabReason } = {}
): Promise<AlbumAutoSearchResult> {
	const { betterThanTier } = options;
	try {
		const choose = (search: { candidates: MusicReleaseCandidate[] }) =>
			search.candidates.find(
				(candidate) =>
					candidate.accepted !== false &&
					Boolean(candidate.guid) &&
					(betterThanTier === undefined || isMusicUpgrade(candidate, betterThanTier)) &&
					releaseMatchesAlbum(album.title, candidate.title, album.artistName)
			);

		// The name check in `choose` needs the uncut list: releases of other
		// artists with the same title can rank above the right one.
		const uncut = { limit: Number.POSITIVE_INFINITY };
		let search = await musicSearchService.searchForAlbum(album.id, uncut);
		let best = choose(search);
		const trackerCandidates = search.candidates;
		if (!best && betterThanTier === undefined) {
			search = await musicSearchService.searchForAlbum(album.id, { ...uncut, soulseek: true });
			best = choose(search);
		}
		if (!best?.guid) {
			recordRejectedMusicReleases(
				album.id,
				// The Soulseek pass replaces the first result set, so keep both
				[...new Set([...trackerCandidates, ...search.candidates])].filter(
					(candidate) =>
						candidate.accepted === false &&
						!candidate.anotherArtist &&
						releaseMatchesAlbum(album.title, candidate.title, album.artistName)
				)
			);
			return {
				albumId: album.id,
				title: album.title,
				grabbed: false,
				releasesFound: search.candidates.length,
				error: betterThanTier === undefined ? 'no accepted release' : 'no better release',
				errorKind: 'no-results'
			};
		}
		const grab = await musicGrabService.grabAlbum(album.id, {
			candidate: best,
			isAutomatic: true,
			grabReason: options.grabReason
		});
		return {
			albumId: album.id,
			title: album.title,
			grabbed: true,
			release: grab.title,
			size: grab.size,
			releasesFound: search.candidates.length
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.warn({ albumId: album.id, err: message }, '[MusicAutoSearch] album search failed');
		return {
			albumId: album.id,
			title: album.title,
			grabbed: false,
			releasesFound: 0,
			error: message,
			errorKind: 'error'
		};
	}
}

/**
 * Search a batch of just-added albums, one at a time.
 *
 * A discography add writes up to 25 albums per call and must not hold the
 * request open while indexers answer, so callers fire this and forget. One
 * album's failure is logged and the batch continues - a dead indexer should
 * not leave the rest of a discography unsearched.
 */
export async function searchAddedAlbums(
	albums: Array<Pick<AlbumSummary, 'id' | 'title' | 'artistName'>>
): Promise<void> {
	for (const album of albums) {
		try {
			const result = await autoSearchAlbum(album);
			logger.info(
				{
					albumId: album.id,
					title: album.title,
					grabbed: result.grabbed,
					release: result.release,
					releasesFound: result.releasesFound,
					error: result.error
				},
				'[MusicAutoSearch] search on add'
			);
		} catch (err) {
			logger.warn(
				{ albumId: album.id, err: err instanceof Error ? err.message : String(err) },
				'[MusicAutoSearch] search on add failed'
			);
		}
	}
}
