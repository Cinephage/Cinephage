/**
 * Shared helpers for the discover page's multi-select ("add several items at
 * once") flow. Kept pure and client-safe so both the page and tests can use
 * them without Svelte state machinery.
 */
import type { TmdbMediaItem } from '#lib/types/tmdb.js';
import {
	getMediaDate,
	getMediaPoster,
	getMediaTitle,
	getMediaTypeLabel
} from '#lib/types/tmdb-guards.js';
import type { MusicRowItem } from '#lib/components/discover/music-row-item.js';

export interface DiscoverVideoSelectionEntry {
	mediaType: 'movie' | 'tv';
	tmdbId: number;
	title: string;
	year?: number;
	posterPath: string | null;
}

export interface DiscoverMusicSelectionEntry {
	mediaType: 'music';
	/** Exactly one of these identifies the album to add - same contract as the add API. */
	releaseGroupMbid?: string;
	deezerAlbumId?: string;
	title: string;
	subtitle?: string | null;
	imageUrl: string | null;
}

export type DiscoverSelectionEntry = DiscoverVideoSelectionEntry | DiscoverMusicSelectionEntry;

function isMusicItem(item: object): item is MusicRowItem {
	return 'media_type' in item && (item as { media_type?: unknown }).media_type === 'music';
}

/**
 * The album a music row selects, whichever kind of row it is: a song selects
 * its album, same as the row's own quick-add. Artist rows and rows already in
 * the library are never selectable - an artist is not one album to add, and
 * an in-library album has nothing left to add.
 */
function musicAlbumRef(item: MusicRowItem): { mbid: string } | { deezerId: number } | null {
	if (item.musicKind === 'artist' || item.inLibrary) return null;
	if (item.mbid) return { mbid: item.mbid };
	const deezerId = item.musicKind === 'song' ? item.deezerAlbumId : item.deezerId;
	return typeof deezerId === 'number' ? { deezerId } : null;
}

/**
 * Stable identity for a selectable discover card. Returns null for items that
 * cannot be added to the library (people, artist rows, in-library rows, or
 * unknown shapes).
 */
export function discoverSelectionKey(item: TmdbMediaItem | MusicRowItem): string | null {
	if (isMusicItem(item)) {
		const ref = musicAlbumRef(item);
		if (!ref) return null;
		return 'mbid' in ref ? `music-mbid-${ref.mbid}` : `music-deezer-${ref.deezerId}`;
	}
	const label = getMediaTypeLabel(item);
	if (label === 'Movie') return `movie-${item.id}`;
	if (label === 'TV') return `tv-${item.id}`;
	return null;
}

/**
 * The data the bulk-add modal needs for one selected card.
 */
export function toDiscoverSelectionEntry(
	item: TmdbMediaItem | MusicRowItem
): DiscoverSelectionEntry | null {
	if (isMusicItem(item)) {
		const ref = musicAlbumRef(item);
		if (!ref) return null;
		return {
			mediaType: 'music',
			releaseGroupMbid: 'mbid' in ref ? ref.mbid : undefined,
			deezerAlbumId: 'deezerId' in ref ? String(ref.deezerId) : undefined,
			// A song's unit of acquisition is its album, same as its own quick-add.
			title:
				item.musicKind === 'song' ? (item.album_title ?? item.title ?? '') : (item.title ?? ''),
			subtitle: item.subtitle ?? null,
			imageUrl: item.image_url ?? null
		};
	}

	const key = discoverSelectionKey(item);
	if (!key) return null;

	const date = getMediaDate(item);
	const parsedYear = date ? new Date(date).getFullYear() : NaN;

	return {
		mediaType: key.startsWith('movie') ? 'movie' : 'tv',
		tmdbId: item.id,
		title: getMediaTitle(item),
		year: Number.isFinite(parsedYear) ? parsedYear : undefined,
		posterPath: getMediaPoster(item)
	};
}

/**
 * Split a list into fixed-size chunks. Bulk endpoints cap their array length
 * (50), so larger selections are added in sequential batches.
 */
export function chunkItems<T>(items: T[], size: number): T[][] {
	if (size < 1) return items.length > 0 ? [items] : [];
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		chunks.push(items.slice(i, i + size));
	}
	return chunks;
}
