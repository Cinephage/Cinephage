/**
 * Which MusicBrainz release group a folder is.
 *
 * Kept away from the scanner so the rule can be tested without a database, a
 * filesystem or the MusicBrainz client - and so there is one answer to "is this
 * folder that album?" rather than a scoring heuristic that drifts per call site.
 */

import { normalizeMusicName } from './audio-folder.js';
import type { MusicReleaseGroup } from './types.js';

export interface AlbumCandidate {
	album: string | null;
	artist: string | null;
	year: number | null;
}

/**
 * The one result a folder may be adopted as, or null.
 *
 * Exact title (accent- and case-insensitive) is the floor: a fuzzy title match
 * is how "Greatest Hits" becomes another artist's compilation. The artist
 * decides between same-titled releases, except for compilations, where the
 * folder says Various Artists and the catalog says the same thing. A tie on
 * year means the folder does not identify one release, so it is left
 * unmatched rather than guessed at.
 */
function pickByIdentity<T>(
	candidate: AlbumCandidate,
	results: T[],
	identify: (result: T) => { title: string; artist: string; year?: number | null }
): T | null {
	const title = normalizeMusicName(candidate.album);
	if (!title) return null;

	const sameTitle = results.filter(
		(result) => normalizeMusicName(identify(result).title) === title
	);
	if (sameTitle.length === 0) return null;

	const artist = normalizeMusicName(candidate.artist);
	const pool = isCompilationArtist(artist)
		? sameTitle
		: sameTitle.filter((result) => {
				const name = normalizeMusicName(identify(result).artist);
				return name === artist || name.includes(artist) || artist.includes(name);
			});
	if (pool.length === 0) return null;

	const ranked = pool
		.map((result) => {
			const { year } = identify(result);
			return {
				result,
				yearDelta:
					candidate.year && year ? Math.abs(candidate.year - year) : Number.MAX_SAFE_INTEGER
			};
		})
		.sort((a, b) => a.yearDelta - b.yearDelta);

	// Two different releases with equally good evidence: refuse the guess.
	if (ranked.length > 1 && ranked[0].yearDelta === ranked[1].yearDelta) return null;

	return ranked[0].result;
}

function isCompilationArtist(normalized: string): boolean {
	return !normalized || ['various artists', 'va', 'v a'].includes(normalized);
}

export function pickReleaseGroup(
	candidate: AlbumCandidate,
	results: MusicReleaseGroup[]
): MusicReleaseGroup | null {
	return pickByIdentity(candidate, results, (group) => ({
		title: group.title,
		artist: group.artist.name,
		year: group.year
	}));
}

/**
 * The same rule for Deezer search results. A compilation or an artist-less
 * folder is never adopted from here: Deezer's title search has nothing else to
 * tell two "Greatest Hits" apart, so those go on to MusicBrainz.
 */
export function pickCatalogAlbum<
	T extends { albumTitle: string; artistName: string; year: number | null }
>(candidate: AlbumCandidate, results: T[]): T | null {
	if (isCompilationArtist(normalizeMusicName(candidate.artist))) return null;
	return pickByIdentity(candidate, results, (match) => ({
		title: match.albumTitle,
		artist: match.artistName,
		year: match.year
	}));
}
