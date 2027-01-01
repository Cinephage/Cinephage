import { describe, expect, it } from 'vitest';
import {
	smartListAutoNote,
	smartListFacts,
	smartListGenreNames,
	smartListKindLabel,
	smartListSortLabel
} from './smartlist-display.js';

const base = {
	name: 'Test',
	mediaType: 'movie',
	listSourceType: 'tmdb-discover',
	sortBy: 'popularity.desc',
	refreshIntervalHours: 24,
	itemLimit: 12,
	autoAddLimit: 2
};

describe('smart list facts', () => {
	it('turns TMDB discover filters into labelled facts', () => {
		const facts = smartListFacts({
			...base,
			filters: {
				yearMin: 2018,
				voteAverageMin: 7,
				voteCountMin: 500,
				withGenres: [878, 28],
				withoutGenres: [27]
			},
			excludeInLibrary: true,
			minimumAvailability: 'released',
			autoAddBehavior: 'disabled'
		});

		expect(facts).toContainEqual({
			label: 'Sorted by',
			value: smartListSortLabel('popularity.desc')
		});
		expect(facts).toContainEqual({ label: 'Years', value: 'From 2018' });
		expect(facts).toContainEqual({ label: 'Rating', value: '7+ · 500+ votes' });
		expect(facts).toContainEqual({ label: 'Genres', value: 'Science Fiction, Action' });
		expect(facts).toContainEqual({ label: 'Exclude', value: 'Horror' });
		expect(facts).toContainEqual({ label: 'Already in library', value: 'Skipped' });
		expect(facts).toContainEqual({ label: 'Availability', value: 'Released' });
		expect(facts).toContainEqual({ label: 'Max items', value: '12 items' });
		expect(facts).toContainEqual({ label: 'Auto-add', value: 'Off' });
	});

	it('sums auto-add with the per-refresh cap', () => {
		const facts = smartListFacts({ ...base, autoAddBehavior: 'add_only', autoAddLimit: 2 });
		expect(facts).toContainEqual({
			label: 'Auto-add',
			value: 'Add to library only · 2 per refresh'
		});
	});

	it('carries music listening facts', () => {
		const facts = smartListFacts({
			...base,
			mediaType: 'music',
			listSourceType: 'user-listening',
			addScope: 'track',
			externalSourceConfig: { recentShare: 70, songLimit: 50, albumLimit: 25 }
		});
		expect(facts).toContainEqual({ label: 'Recent vs all-time', value: '70% recent' });
		expect(facts).toContainEqual({
			label: 'Pulled per refresh',
			value: 'Up to 50 songs · 25 albums'
		});
		expect(facts).toContainEqual({ label: 'Add scope', value: 'Just the track' });
	});

	it('names genre ids and list kinds', () => {
		expect(smartListGenreNames([878, 28, 35], 2)).toBe('Science Fiction, Action');
		expect(smartListGenreNames([99999])).toBe('');
		expect(smartListKindLabel({ ...base, mediaType: 'movie' })).toBe('Movie list');
		expect(smartListKindLabel({ ...base, mediaType: 'tv' })).toBe('TV list');
		expect(smartListKindLabel({ ...base, mediaType: 'music' })).toBe('Music list');
	});
});

describe('smart list auto notes', () => {
	it('explains each mode in one line', () => {
		expect(smartListAutoNote({ ...base, autoAddBehavior: 'disabled' })).toBe(
			'A refresh updates the list. Nothing is added to your library unless you add it yourself or turn auto-add on.'
		);
		expect(smartListAutoNote({ ...base, autoAddBehavior: 'add_only', autoAddLimit: 2 })).toBe(
			'Each refresh adds up to 2 picks from this list to the library. It does not start a download search.'
		);
		expect(smartListAutoNote({ ...base, autoAddBehavior: 'add_and_search', autoAddLimit: 3 })).toBe(
			'Each refresh adds up to 3 picks from this list and starts a download search for them.'
		);
	});

	it('keeps the music wording about the track cap', () => {
		const note = smartListAutoNote({
			...base,
			mediaType: 'music',
			autoAddBehavior: 'add_only',
			autoAddLimit: 2
		});
		expect(note).toContain('up to 2 single-track saves');
		expect(note).toContain('albums and discographies bypass that cap');
	});
});
