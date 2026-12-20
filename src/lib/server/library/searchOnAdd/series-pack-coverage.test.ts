import { describe, it, expect } from 'vitest';
import { selectCoveredEpisodeIds, type CoverageEpisode } from './series-pack-coverage.js';
import { releaseParser } from '#lib/server/indexers/parser/ReleaseParser.js';
import type { EpisodeInfo } from '#lib/server/indexers/parser/types.js';

// Four seasons of eight episodes, all missing: the shape of a freshly added show.
const missing: CoverageEpisode[] = [1, 2, 3, 4].flatMap((season) =>
	Array.from({ length: 8 }, (_, i) => ({
		id: `s${season}e${i + 1}`,
		seasonNumber: season,
		episodeNumber: i + 1
	}))
);

function info(overrides: Partial<EpisodeInfo>): EpisodeInfo {
	return { isSeasonPack: false, isCompleteSeries: false, isDaily: false, ...overrides };
}

describe('selectCoveredEpisodeIds', () => {
	it('claims only season 1 for a single-season pack found by a series search', () => {
		const parsed = releaseParser.parse(
			'Barry S01 Hybrid 2160p MAX WEB-DL DDP 5.1 DV HDR x265-NTb'
		).episode;

		const covered = selectCoveredEpisodeIds(parsed, missing);

		expect(covered).toHaveLength(8);
		expect(covered.every((id) => id.startsWith('s1e'))).toBe(true);
	});

	it('claims every missing episode for a complete series pack', () => {
		const covered = selectCoveredEpisodeIds(
			info({ isSeasonPack: true, isCompleteSeries: true }),
			missing
		);

		expect(covered).toHaveLength(32);
	});

	it('claims the listed seasons of a multi-season pack', () => {
		const parsed = releaseParser.parse('Barry.S02-S03.1080p.WEB-DL.x264-GRP').episode;

		const covered = selectCoveredEpisodeIds(parsed, missing);

		expect(covered).toHaveLength(16);
		expect(covered.every((id) => id.startsWith('s2e') || id.startsWith('s3e'))).toBe(true);
	});

	it('claims only the named episodes of an episode release', () => {
		const covered = selectCoveredEpisodeIds(info({ season: 2, episodes: [3, 4] }), missing);

		expect(covered).toEqual(['s2e3', 's2e4']);
	});

	it('claims only the named episodes of a multi-season release that is not a pack', () => {
		const covered = selectCoveredEpisodeIds(
			info({ seasons: [2, 3], episodes: [1, 2], isSeasonPack: false }),
			missing
		);

		expect(covered).toEqual(['s2e1', 's2e2', 's3e1', 's3e2']);
	});

	it('claims nothing when the pack season has no missing episode', () => {
		const covered = selectCoveredEpisodeIds(info({ season: 5, isSeasonPack: true }), missing);

		expect(covered).toEqual([]);
	});

	it('claims nothing when the release carries no usable episode info', () => {
		expect(selectCoveredEpisodeIds(undefined, missing)).toEqual([]);
		expect(selectCoveredEpisodeIds(info({}), missing)).toEqual([]);
		expect(selectCoveredEpisodeIds(info({ season: 1 }), missing)).toEqual([]);
		expect(
			selectCoveredEpisodeIds(info({ isDaily: true, airDate: '2019-03-31' }), missing)
		).toEqual([]);
	});
});
