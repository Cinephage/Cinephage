import { describe, expect, it } from 'vitest';
import type { MusicTrackCard } from './track-cards.js';
import {
	canonicalGenre,
	interleaveByArtist,
	mixIdForGenre,
	planDailyMixes,
	summarizeMixes
} from './mixes.js';

function card(id: string, artistId: string, albumId: string, trackNumber: number): MusicTrackCard {
	return {
		id,
		title: id,
		artistId,
		artistName: artistId,
		albumId,
		albumTitle: albumId,
		year: 2001,
		duration: 180,
		discNumber: 1,
		trackNumber,
		position: trackNumber,
		hasFile: true,
		streamSource: null,
		coverUrl: `/api/music/albums/${albumId}/cover`
	};
}

function track(id: string, artistId: string, trackNumber = 1): MusicTrackCard {
	return card(id, artistId, `album-${artistId}`, trackNumber);
}

describe('canonicalGenre', () => {
	it('maps the first recognised provider tag to one top-level genre', () => {
		expect(canonicalGenre(['club', 'dance', 'disco', 'edm', 'electronic', 'french house'])).toBe(
			'Electronic'
		);
		expect(canonicalGenre(['chanson française', 'europop', 'pop'])).toBe('Chanson');
		expect(canonicalGenre(['deep soul', 'gospel', 'r&b', 'soul'])).toBe('Soul & R&B');
		expect(canonicalGenre(['east coast hip hop', 'hip hop'])).toBe('Hip-Hop');
		expect(canonicalGenre(['rock'])).toBe('Rock');
	});

	it('falls back to keywords for unfamiliar tags and null when nothing matches', () => {
		expect(canonicalGenre(['melodic trance'])).toBe('Electronic');
		expect(canonicalGenre(['contemporary r&b'])).toBe('Soul & R&B');
		expect(canonicalGenre(['polka'])).toBeNull();
		expect(canonicalGenre(null)).toBeNull();
	});
});

describe('mixIdForGenre', () => {
	it('is a stable URL-safe slug', () => {
		expect(mixIdForGenre('Soul & R&B')).toBe('soul-r-b');
		expect(mixIdForGenre('Hip-Hop')).toBe('hip-hop');
		expect(mixIdForGenre('Chanson')).toBe('chanson');
	});
});

describe('interleaveByArtist', () => {
	it('spreads tracks across artists instead of blocking by artist', () => {
		const cards = [
			...Array.from({ length: 6 }, (_, index) => track(`a${index}`, 'artist-a', index + 1)),
			...Array.from({ length: 4 }, (_, index) => track(`b${index}`, 'artist-b', index + 1))
		];
		const picked = interleaveByArtist(cards, () => 0.5, 8);
		expect(picked).toHaveLength(8);
		expect(
			picked.every((entry, index) => index === 0 || entry.artistId !== picked[index - 1].artistId)
		).toBe(true);
	});
});

describe('planDailyMixes', () => {
	const sources = [
		...Array.from({ length: 4 }, (_, index) => ({
			card: track(`e${index}`, 'daft', index + 1),
			genres: ['electronic']
		})),
		...Array.from({ length: 5 }, (_, index) => ({
			card: track(`c${index}`, index % 2 === 0 ? 'adamo' : 'aznavour', index + 1),
			genres: ['chanson française']
		})),
		{ card: track('x0', 'small'), genres: ['polka'] },
		{ card: track('x1', 'small', 2), genres: ['polka'] }
	];

	it('groups playable tracks into a mix per genre with at least three tracks', () => {
		const mixes = planDailyMixes(sources, '2026-12-25');
		expect(mixes.map((mix) => mix.id)).toEqual(['chanson', 'electronic']);
		expect(mixes[0]).toMatchObject({
			title: 'Chanson Mix',
			genre: 'Chanson',
			trackCount: 5
		});
		expect(mixes[0].subtitle).toContain('adamo');
		expect(mixes[0].coverUrls.length).toBeLessThanOrEqual(4);
	});

	it('is stable for a day and rotates with the day bucket', () => {
		const first = planDailyMixes(sources, '2026-12-25');
		const again = planDailyMixes(sources, '2026-12-25');
		expect(first).toEqual(again);
		const nextDay = planDailyMixes(sources, '2026-12-26');
		expect(nextDay[0].entries.map((entry) => entry.id)).not.toEqual(
			first[0].entries.map((entry) => entry.id)
		);
	});

	it('falls back to one library mix when no track has a recognised genre', () => {
		const untagged = [
			{ card: track('u1', 'a'), genres: null },
			{ card: track('u2', 'b'), genres: ['polka'] },
			{ card: track('u3', 'c'), genres: [] }
		];
		const mixes = planDailyMixes(untagged, '2026-12-25');
		expect(mixes).toHaveLength(1);
		expect(mixes[0]).toMatchObject({ id: 'library', title: 'Library Mix', trackCount: 3 });
	});

	it('summaries carry no entries', () => {
		const summaries = summarizeMixes(planDailyMixes(sources, '2026-12-25'));
		expect(summaries[0]).not.toHaveProperty('entries');
		expect(summaries[0]).toHaveProperty('trackCount', 5);
	});
});
