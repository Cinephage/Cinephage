import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	MovieCutoffUnmetSpecification,
	EpisodeCutoffUnmetSpecification,
	isMovieCutoffUnmet,
	isEpisodeCutoffUnmet
} from './CutoffUnmetSpecification.js';
import type { MovieContext, EpisodeContext } from './types.js';
import { RejectionReason } from './types.js';
import {
	createMovie,
	createMovieFile,
	createEpisodeFile,
	createSeries,
	createEpisode
} from '../../../../test/fixtures/media.js';
import { createScoringProfile } from '../../../../test/fixtures/releases.js';

// A 1080p WEB-DL scores 500, a 2160p remux 900.
const FORMAT_SCORES = {
	'resolution-2160p': 500,
	'resolution-1080p': 300,
	'source-remux': 400,
	'source-webdl': 200,
	'banned-cam': -999999
};

const getProfile = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/quality/index.js', () => ({ qualityFilter: { getProfile } }));

beforeEach(() => {
	getProfile.mockReset().mockImplementation(async (id: string) => ({
		...createScoringProfile({ id, formatScores: FORMAT_SCORES })
	}));
});

// Typed adapter consts (arrow functions, not FunctionDeclarations - not subject to the create* ban)
const testMovieFile = (
	overrides?: Parameters<typeof createMovieFile>[0]
): MovieContext['existingFile'] =>
	createMovieFile(overrides) as unknown as MovieContext['existingFile'];
const testEpisodeFile = (
	overrides?: Parameters<typeof createEpisodeFile>[0]
): EpisodeContext['existingFile'] =>
	createEpisodeFile(overrides) as unknown as EpisodeContext['existingFile'];
const testProfile = (
	overrides?: Parameters<typeof createScoringProfile>[0]
): MovieContext['profile'] => createScoringProfile(overrides) as unknown as MovieContext['profile'];
const testEpisode = (overrides?: Parameters<typeof createEpisode>[0]): EpisodeContext['episode'] =>
	createEpisode(overrides) as unknown as EpisodeContext['episode'];

function createMovieContext(overrides: Partial<MovieContext> = {}): MovieContext {
	return {
		movie: createMovie({ id: '1', tmdbId: 1 }) as unknown as MovieContext['movie'],
		existingFile: createMovieFile({
			id: '1',
			movieId: '1',
			relativePath: 'Test.Movie.2024.1080p.WEB-DL.mkv',
			sceneName: 'Test.Movie.2024.1080p.WEB-DL'
		}) as unknown as MovieContext['existingFile'],
		profile: createScoringProfile({
			id: 'best',
			name: 'Best',
			upgradesAllowed: true,
			upgradeUntilScore: 15000
		}) as unknown as MovieContext['profile'],
		...overrides
	};
}

function createEpisodeContext(overrides: Partial<EpisodeContext> = {}): EpisodeContext {
	return {
		series: createSeries({ id: '1', tmdbId: 1 }) as unknown as EpisodeContext['series'],
		episode: createEpisode({
			id: '1',
			seriesId: '1',
			seasonNumber: 1,
			episodeNumber: 1
		}) as unknown as EpisodeContext['episode'],
		existingFile: createEpisodeFile({
			id: '1',
			seriesId: '1',
			seasonNumber: 1,
			relativePath: 'Test.Show.S01E01.1080p.WEB-DL.mkv',
			sceneName: 'Test.Show.S01E01.1080p.WEB-DL'
		}) as unknown as EpisodeContext['existingFile'],
		profile: createScoringProfile({
			id: 'best',
			name: 'Best',
			upgradesAllowed: true,
			upgradeUntilScore: 15000
		}) as unknown as EpisodeContext['profile'],
		...overrides
	};
}

describe('MovieCutoffUnmetSpecification', () => {
	let spec: MovieCutoffUnmetSpecification;

	beforeEach(() => {
		spec = new MovieCutoffUnmetSpecification();
	});

	describe('Basic Validation', () => {
		it('should reject when no existing file', async () => {
			const context = createMovieContext({ existingFile: null });

			const result = await spec.isSatisfied(context);

			expect(result.accepted).toBe(false);
			expect(result.reason).toBe('no_existing_file');
		});

		it('should reject when no profile', async () => {
			const context = createMovieContext({ profile: null });

			const result = await spec.isSatisfied(context);

			expect(result.accepted).toBe(false);
			expect(result.reason).toBe(RejectionReason.NO_PROFILE);
		});

		it('should reject when upgrades not allowed', async () => {
			const context = createMovieContext({
				profile: testProfile({ upgradesAllowed: false })
			});

			const result = await spec.isSatisfied(context);

			expect(result.accepted).toBe(false);
			expect(result.reason).toBe(RejectionReason.UPGRADES_NOT_ALLOWED);
		});
	});

	describe('Cutoff', () => {
		const WEBDL_1080P = 'Test.Movie.2024.1080p.WEB-DL-GROUP';

		it.each([
			['below the cutoff', WEBDL_1080P, 501, true],
			['at the cutoff', WEBDL_1080P, 500, false],
			['above the cutoff', 'Test.Movie.2024.2160p.BluRay.REMUX-GROUP', 501, false],
			['banned by the profile', 'Test.Movie.2024.1080p.CAM-GROUP', 500, true],
			['in a profile without a cutoff', WEBDL_1080P, -1, true],
			['in a profile with cutoff 0', WEBDL_1080P, 0, true]
		])('file %s', async (_case, sceneName, upgradeUntilScore, searched) => {
			const context = createMovieContext({
				existingFile: testMovieFile({ sceneName, quality: null }),
				profile: testProfile({ upgradeUntilScore })
			});

			expect(await spec.isSatisfied(context)).toEqual(
				searched
					? { accepted: true }
					: { accepted: false, reason: RejectionReason.ALREADY_AT_CUTOFF }
			);
		});

		it('scores the stored quality where the name does not tell', async () => {
			const context = createMovieContext({
				existingFile: testMovieFile({
					sceneName: 'Test Movie',
					quality: { resolution: '1080p', source: 'webdl' }
				}),
				profile: testProfile({ upgradeUntilScore: 500 })
			});

			expect((await spec.isSatisfied(context)).reason).toBe(RejectionReason.ALREADY_AT_CUTOFF);
		});

		it('keeps searching when the profile cannot be loaded', async () => {
			getProfile.mockResolvedValue(null);
			const context = createMovieContext({ profile: testProfile({ upgradeUntilScore: 1 }) });

			expect((await spec.isSatisfied(context)).accepted).toBe(true);
		});
	});

	describe('Convenience Functions', () => {
		it('isMovieCutoffUnmet should return true when upgrades allowed', async () => {
			const context = createMovieContext({
				existingFile: testMovieFile({
					sceneName: 'Test.Movie.2024.1080p.WEB-DL-GROUP'
				}),
				profile: testProfile()
			});

			const result = await isMovieCutoffUnmet(context);

			expect(result).toBe(true);
		});

		it('isMovieCutoffUnmet should return false when upgrades not allowed', async () => {
			const context = createMovieContext({
				existingFile: testMovieFile({
					sceneName: 'Test.Movie.2024.720p.WEB-DL-GROUP'
				}),
				profile: testProfile({ upgradesAllowed: false })
			});

			const result = await isMovieCutoffUnmet(context);

			expect(result).toBe(false);
		});
	});
});

describe('EpisodeCutoffUnmetSpecification', () => {
	let spec: EpisodeCutoffUnmetSpecification;

	beforeEach(() => {
		spec = new EpisodeCutoffUnmetSpecification();
	});

	it('should accept when upgrades allowed', async () => {
		const context = createEpisodeContext({
			existingFile: testEpisodeFile({
				sceneName: 'Test.Show.S01E01.1080p.WEB-DL-GROUP'
			}),
			profile: testProfile()
		});

		const result = await spec.isSatisfied(context);

		expect(result.accepted).toBe(true);
	});

	it('should reject a file at the cutoff', async () => {
		const context = createEpisodeContext({
			existingFile: testEpisodeFile({
				sceneName: 'Test.Show.S01E01.1080p.WEB-DL-GROUP',
				quality: null
			}),
			profile: testProfile({ upgradeUntilScore: 500 })
		});

		const result = await spec.isSatisfied(context);

		expect(result.accepted).toBe(false);
		expect(result.reason).toBe(RejectionReason.ALREADY_AT_CUTOFF);
	});

	it('should reject when upgrades not allowed', async () => {
		const context = createEpisodeContext({
			existingFile: testEpisodeFile({
				sceneName: 'Test.Show.S01E01.720p.WEB-DL-GROUP'
			}),
			profile: testProfile({ upgradesAllowed: false })
		});

		const result = await spec.isSatisfied(context);

		expect(result.accepted).toBe(false);
		expect(result.reason).toBe(RejectionReason.UPGRADES_NOT_ALLOWED);
	});

	it('isEpisodeCutoffUnmet should return boolean', async () => {
		const context = createEpisodeContext({
			existingFile: testEpisodeFile({
				sceneName: 'Test.Show.S01E01.720p.WEB-DL-GROUP'
			}),
			profile: testProfile()
		});

		const result = await isEpisodeCutoffUnmet(context);

		expect(typeof result).toBe('boolean');
		expect(result).toBe(true);
	});
});

describe('Profile upgradesAllowed', () => {
	let movieSpec: MovieCutoffUnmetSpecification;
	let episodeSpec: EpisodeCutoffUnmetSpecification;

	beforeEach(() => {
		movieSpec = new MovieCutoffUnmetSpecification();
		episodeSpec = new EpisodeCutoffUnmetSpecification();
	});

	it('should always reject when upgradesAllowed is false regardless of quality', async () => {
		const context = createMovieContext({
			existingFile: testMovieFile({
				sceneName: 'Test.Movie.2024.480p.HDTV-GROUP'
			}),
			profile: testProfile({ upgradesAllowed: false, upgradeUntilScore: 100000 })
		});

		const result = await movieSpec.isSatisfied(context);
		expect(result.accepted).toBe(false);
		expect(result.reason).toBe(RejectionReason.UPGRADES_NOT_ALLOWED);
	});

	it('should accept episode when upgradesAllowed is true', async () => {
		const context = createEpisodeContext({
			episode: testEpisode({ title: 'Test Episode' }),
			existingFile: testEpisodeFile({
				sceneName: 'Test.Show.S01E01.1080p.WEB-DL'
			}),
			profile: testProfile({ upgradesAllowed: true })
		});

		const result = await episodeSpec.isSatisfied(context);
		expect(result.accepted).toBe(true);
	});

	it('should reject episode when upgradesAllowed is false', async () => {
		const context = createEpisodeContext({
			episode: testEpisode({ title: 'Test Episode' }),
			existingFile: testEpisodeFile({
				sceneName: 'Test.Show.S01E01.1080p.WEB-DL'
			}),
			profile: testProfile({ upgradesAllowed: false })
		});

		const result = await episodeSpec.isSatisfied(context);
		expect(result.accepted).toBe(false);
		expect(result.reason).toBe(RejectionReason.UPGRADES_NOT_ALLOWED);
	});
});
