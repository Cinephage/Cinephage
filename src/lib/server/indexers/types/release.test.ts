import { describe, it, expect } from 'vitest';
import { getEpisodeInfo } from './release.js';
import type { EnhancedReleaseResult } from './index.js';

function release(overrides: Record<string, unknown> = {}): EnhancedReleaseResult {
	return {
		title: 'Show.2024.01.01.1080p.WEB.h264-GROUP',
		protocol: 'torrent',
		...overrides
	} as unknown as EnhancedReleaseResult;
}

describe('getEpisodeInfo', () => {
	it('forwards isDaily from parsed.episode so daily-show releases can be identified downstream', () => {
		const info = getEpisodeInfo(
			release({
				parsed: {
					episode: {
						isSeasonPack: false,
						isCompleteSeries: false,
						isDaily: true,
						airDate: '2024-01-01'
					}
				}
			})
		);

		expect(info?.isDaily).toBe(true);
	});

	it('defaults isDaily to false when parsed.episode does not flag it', () => {
		const info = getEpisodeInfo(
			release({
				parsed: { episode: { season: 1, isSeasonPack: true, isCompleteSeries: false } }
			})
		);

		expect(info?.isDaily).toBe(false);
	});

	it('defaults isDaily to false for an episodeMatch-only release, which has no daily-show concept', () => {
		const info = getEpisodeInfo(
			release({
				parsed: {},
				episodeMatch: { season: 1, episodes: [1], isSeasonPack: false }
			})
		);

		expect(info?.isDaily).toBe(false);
	});
});
