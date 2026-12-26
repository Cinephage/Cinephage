import { describe, expect, it } from 'vitest';
import type { MusicTrackCard } from './track-cards.js';
import {
	canonicalGenre,
	interleaveByArtist,
	mixIdForGenre,
	planDailyMixes,
	planUserMix,
	summarizeMixes,
	USER_MIX_ID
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

describe('planUserMix', () => {
	const sources = [
		...Array.from({ length: 5 }, (_, index) => ({
			card: track(`e${index}`, 'daft', index + 1),
			genres: ['electronic']
		})),
		...Array.from({ length: 3 }, (_, index) => ({
			card: track(`s${index}`, 'sim', index + 1),
			genres: ['house']
		})),
		...Array.from({ length: 4 }, (_, index) => ({
			card: track(`r${index}`, 'rock', index + 1),
			genres: ['rock']
		}))
	];
	const plays = [
		{ trackId: 'e0', playCount: 5, lastPlayedAt: '2026-12-24T10:00:00.000Z' },
		{ trackId: 'e1', playCount: 2, lastPlayedAt: '2026-12-25T10:00:00.000Z' }
	];

	it('returns null when the user has no plays', () => {
		expect(planUserMix(sources, [], '2026-12-25', 'user-a')).toBeNull();
	});

	it('leads with the played artist and fills from same genre and unplayed artists', () => {
		const mix = planUserMix(sources, plays, '2026-12-25', 'user-a');
		expect(mix).not.toBeNull();
		expect(mix!.id).toBe(USER_MIX_ID);
		expect(mix!.title).toBe('Your Mix');
		expect(mix!.genre).toBe('Electronic');
		expect(mix!.entries[0].artistId).toBe('daft');
		expect(new Set(mix!.entries.map((entry) => entry.artistId))).toEqual(
			new Set(['daft', 'sim', 'rock'])
		);
		expect(mix!.entries.filter((entry) => entry.artistId === 'daft').length).toBeLessThanOrEqual(4);
		expect(mix!.entries.filter((entry) => entry.artistId === 'sim').length).toBeLessThanOrEqual(2);
		expect(mix!.trackCount).toBe(mix!.entries.length);
	});

	it('is stable per user and day, and another user gets their own mix', () => {
		const first = planUserMix(sources, plays, '2026-12-25', 'user-a');
		const again = planUserMix(sources, plays, '2026-12-25', 'user-a');
		expect(first!.entries.map((entry) => entry.id)).toEqual(
			again!.entries.map((entry) => entry.id)
		);
		const own = planUserMix(
			sources,
			[{ trackId: 'r0', playCount: 4, lastPlayedAt: '2026-12-25T00:00:00.000Z' }],
			'2026-12-25',
			'user-b'
		);
		expect(own!.entries[0].artistId).toBe('rock');
		expect(own!.genre).toBe('Rock');
		expect(own!.entries.map((entry) => entry.id)).not.toEqual(
			first!.entries.map((entry) => entry.id)
		);
	});

	it('ignores plays whose track is not in the playable library and refuses a one-track mix', () => {
		const oneTrack = [{ card: track('only', 'solo'), genres: ['pop'] }];
		expect(
			planUserMix(
				oneTrack,
				[{ trackId: 'only', playCount: 3, lastPlayedAt: '2026-12-25T00:00:00.000Z' }],
				'2026-12-25',
				'user-a'
			)
		).toBeNull();
		expect(
			planUserMix(
				oneTrack,
				[{ trackId: 'gone', playCount: 3, lastPlayedAt: '2026-12-25T00:00:00.000Z' }],
				'2026-12-25',
				'user-a'
			)
		).toBeNull();
	});
});
