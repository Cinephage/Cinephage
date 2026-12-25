import { describe, expect, it } from 'vitest';
import { albumRelevance, musicSearchQuery } from './MusicSearchService.js';

describe('musicSearchQuery', () => {
	it.each([
		['The Life of a Showgirl: The Encore', 'The Life of a Showgirl The Encore'],
		['1989 (Taylor\u2019s version)', '1989 Taylors version'],
		['Help!', 'Help']
	])('drops punctuation from %s', (album, expected) => {
		expect(musicSearchQuery(album)).toBe(expected);
	});

	it('keeps punctuation that is part of a name', () => {
		expect(musicSearchQuery('P!nk', '...')).toBe('P!nk');
		expect(musicSearchQuery('!!!')).toBe('!!!');
	});

	it('still recognises the release names those searches return', () => {
		expect(
			albumRelevance(
				'Taylor Swift-The Life of a Showgirl- The Encore [E] [2026-FLAC-TR24 48]',
				'The Life of a Showgirl: The Encore'
			)
		).toBe(1);
		expect(
			albumRelevance('Taylor Swift-1989 (Taylors Version)-WEB-2023', '1989 (Taylor\u2019s version)')
		).toBe(1);
	});
});
