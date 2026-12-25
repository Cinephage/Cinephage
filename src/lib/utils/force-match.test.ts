import { describe, it, expect } from 'vitest';
import { isForceMatchEligible } from './force-match.js';

const album = (artistName: string, confidence = 0.9) => ({
	musicId: { kind: 'newAlbum' },
	artistName,
	confidence
});

const music = (suggestedMatches: unknown, reason = 'no_match') => ({
	mediaType: 'music',
	reason,
	parsedArtist: 'Test Band',
	suggestedMatches
});

describe('isForceMatchEligible', () => {
	it('takes a confident album by the same artist', () => {
		expect(isForceMatchEligible(music([album('Test Band')]), 0.9)).toBe(true);
	});

	it('leaves another artist, a tie or a low score to a person', () => {
		expect(isForceMatchEligible(music([album('Someone Else')]), 0.9)).toBe(false);
		expect(isForceMatchEligible(music([album('Test Band'), album('Test Band')]), 0.9)).toBe(false);
		expect(isForceMatchEligible(music([album('Test Band', 0.7)]), 0.9)).toBe(false);
	});

	it('includes files the user unmatched, video too', () => {
		expect(
			isForceMatchEligible(
				{
					mediaType: 'tv',
					reason: 'released',
					parsedArtist: null,
					suggestedMatches: [{ tmdbId: 1, confidence: 1 }]
				},
				0.9
			)
		).toBe(true);
	});
});
