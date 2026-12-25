import { describe, expect, it } from 'vitest';

import { chunkItems, discoverSelectionKey, toDiscoverSelectionEntry } from './discoverSelection.js';
import type { TmdbMediaItem } from '#lib/types/tmdb.js';
import type { MusicRowItem } from '#lib/components/discover/music-row-item.js';

const movie = {
	id: 603,
	media_type: 'movie',
	title: 'The Matrix',
	release_date: '1999-03-31',
	poster_path: '/matrix.jpg'
} as unknown as TmdbMediaItem;

const show = {
	id: 1396,
	media_type: 'tv',
	name: 'Breaking Bad',
	first_air_date: '2008-01-20',
	poster_path: '/bb.jpg'
} as unknown as TmdbMediaItem;

const person = { id: 6384, media_type: 'person', name: 'Keanu Reeves' } as unknown as TmdbMediaItem;

const mbidAlbum: MusicRowItem = {
	id: 'rg-discovery',
	title: 'Discovery',
	subtitle: 'Daft Punk',
	image_url: '/cover.jpg',
	media_type: 'music',
	mbid: 'rg-discovery',
	musicKind: 'album'
};

const deezerAlbum: MusicRowItem = {
	id: 'deezer-album-42',
	title: 'Random Access Memories',
	subtitle: 'Daft Punk',
	image_url: '/cover2.jpg',
	media_type: 'music',
	mbid: null,
	musicKind: 'album',
	deezerId: 42
};

const deezerSong: MusicRowItem = {
	id: 'deezer-track-7',
	title: 'Get Lucky',
	subtitle: 'Daft Punk',
	image_url: '/cover2.jpg',
	media_type: 'music',
	mbid: null,
	musicKind: 'song',
	album_title: 'Random Access Memories',
	deezerAlbumId: 42
};

const artistRow: MusicRowItem = {
	id: 'deezer-artist-1',
	title: 'Daft Punk',
	media_type: 'music',
	musicKind: 'artist',
	deezerId: 1
};

const alreadyAdded: MusicRowItem = {
	...mbidAlbum,
	inLibrary: true
};

describe('discoverSelectionKey', () => {
	it('keys movies and tv shows with their media type', () => {
		expect(discoverSelectionKey(movie)).toBe('movie-603');
		expect(discoverSelectionKey(show)).toBe('tv-1396');
	});

	it('returns null for non-addable items', () => {
		expect(discoverSelectionKey(person)).toBeNull();
	});

	it('keys a music album by mbid when it has one', () => {
		expect(discoverSelectionKey(mbidAlbum)).toBe('music-mbid-rg-discovery');
	});

	it('keys a Deezer-only album by its Deezer id', () => {
		expect(discoverSelectionKey(deezerAlbum)).toBe('music-deezer-42');
	});

	it('keys a song by its album, the same as the album row', () => {
		expect(discoverSelectionKey(deezerSong)).toBe('music-deezer-42');
	});

	it('returns null for an artist row and an already-added album', () => {
		expect(discoverSelectionKey(artistRow)).toBeNull();
		expect(discoverSelectionKey(alreadyAdded)).toBeNull();
	});
});

describe('toDiscoverSelectionEntry', () => {
	it('maps a movie to its add payload', () => {
		expect(toDiscoverSelectionEntry(movie)).toEqual({
			mediaType: 'movie',
			tmdbId: 603,
			title: 'The Matrix',
			year: 1999,
			posterPath: '/matrix.jpg'
		});
	});

	it('maps a tv show using its first air date', () => {
		expect(toDiscoverSelectionEntry(show)).toEqual({
			mediaType: 'tv',
			tmdbId: 1396,
			title: 'Breaking Bad',
			year: 2008,
			posterPath: '/bb.jpg'
		});
	});

	it('ignores missing dates', () => {
		const undated = { ...movie, release_date: undefined } as unknown as TmdbMediaItem;
		const entry = toDiscoverSelectionEntry(undated);
		expect(entry && 'year' in entry ? entry.year : undefined).toBeUndefined();
	});

	it('returns null for people', () => {
		expect(toDiscoverSelectionEntry(person)).toBeNull();
	});

	it('maps an mbid album to its add payload', () => {
		expect(toDiscoverSelectionEntry(mbidAlbum)).toEqual({
			mediaType: 'music',
			releaseGroupMbid: 'rg-discovery',
			deezerAlbumId: undefined,
			title: 'Discovery',
			subtitle: 'Daft Punk',
			imageUrl: '/cover.jpg'
		});
	});

	it('maps a song to its album, with the album title', () => {
		expect(toDiscoverSelectionEntry(deezerSong)).toEqual({
			mediaType: 'music',
			releaseGroupMbid: undefined,
			deezerAlbumId: '42',
			title: 'Random Access Memories',
			subtitle: 'Daft Punk',
			imageUrl: '/cover2.jpg'
		});
	});

	it('returns null for an artist row and an already-added album', () => {
		expect(toDiscoverSelectionEntry(artistRow)).toBeNull();
		expect(toDiscoverSelectionEntry(alreadyAdded)).toBeNull();
	});
});

describe('chunkItems', () => {
	it('splits into fixed-size batches', () => {
		expect(chunkItems([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
	});

	it('returns a single batch when the list fits', () => {
		expect(chunkItems([1, 2], 50)).toEqual([[1, 2]]);
	});

	it('handles empty lists', () => {
		expect(chunkItems([], 10)).toEqual([]);
	});
});
