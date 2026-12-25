import { describe, expect, it } from 'vitest';
import { parseReleaseEpisode } from './Subf2mProvider.js';

describe('parseReleaseEpisode', () => {
	it('reads the SxxEyy form', () => {
		expect(parseReleaseEpisode('Dexter.S04E02.720p.BluRay.x264-REWARD')).toEqual({
			season: 4,
			episode: 2
		});
	});

	it('reads the episode number of an anime release', () => {
		expect(
			parseReleaseEpisode('[Crunchyroll] Dragon Quest: The Adventure of Dai (2020) - 38')
		).toEqual({ season: undefined, episode: 38 });
		expect(parseReleaseEpisode('[SubsPlease] Frieren - 05v2 (1080p) [A1B2C3D4].mkv')).toEqual({
			season: undefined,
			episode: 5
		});
	});

	it('keeps a season pack without an episode number', () => {
		expect(parseReleaseEpisode('Dexter Season 4 Complete 720p BluRay')).toEqual({
			season: 4,
			episode: undefined
		});
	});

	it('does not take a year or a resolution for an episode number', () => {
		expect(parseReleaseEpisode('Dragon Quest - 2020 - WEB 1080p')).toEqual({
			season: undefined,
			episode: undefined
		});
		expect(parseReleaseEpisode('Dragon Quest Dai no Daibouken (2020) WEB 1080p')).toEqual({
			season: undefined,
			episode: undefined
		});
	});
});
