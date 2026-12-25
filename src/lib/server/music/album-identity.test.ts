import { describe, expect, it } from 'vitest';
import { matchStoredAlbum, type StoredAlbum } from './album-identity.js';

const stored: StoredAlbum = {
	id: 'a1',
	mbid: 'rg-red-tv',
	deezerId: null,
	barcode: '602438737635',
	title: 'Red (Taylor’s version)',
	artist: 'Taylor Swift',
	primaryType: 'Album',
	hasFile: true
};
const deezer = { deezerId: 272247412, artist: 'Taylor Swift', primaryType: 'Album' };

describe('matchStoredAlbum', () => {
	it('matches across providers despite quote style, casing and another barcode', () => {
		const ref = { ...deezer, title: "Red (Taylor's Version)", barcode: '602438519330' };

		expect(matchStoredAlbum([stored], ref)?.id).toBe('a1');
	});

	it('keeps editions, singles and other MusicBrainz releases apart', () => {
		expect(matchStoredAlbum([stored], { ...deezer, title: 'Red' })).toBeNull();
		expect(
			matchStoredAlbum([stored], {
				...deezer,
				title: "Red (Taylor's Version)",
				primaryType: 'Single'
			})
		).toBeNull();
		expect(
			matchStoredAlbum([stored], {
				mbid: 'rg-other',
				title: "Red (Taylor's Version)",
				artist: 'Taylor Swift'
			})
		).toBeNull();
	});
});
