/**
 * Upgrade searches for a file whose release title claims an audio language the
 * probe disproves: the item stays wanted, and a release in the wanted language
 * counts as an upgrade although both titles claim the same.
 *
 * Real in-memory DB, specifications and scoring; only the external
 * collaborators are mocked.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import {
	customFormats,
	episodeFiles,
	episodes,
	languageProfiles,
	languageSettings,
	movieFiles,
	movies,
	rootFolders,
	scoringProfiles,
	seasons,
	series
} from '#lib/server/db/schema.js';
import type { FormatCondition } from '#lib/server/scoring/types.js';
import type { StreamInventory } from '#lib/types/playback.js';
import { UpgradeStage } from '#lib/server/filters/stages/grab/UpgradeStage.js';
import { makeGrabDecisionContext } from '../../../../test/fixtures/filters.js';
import { createSearchRelease, createGrabResponse } from '../../../../test/fixtures/releases.js';

const testDb: TestDatabase = createTestDb();

// Real DB backing the service and the resolver.
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const searchEnhancedMock = vi.hoisted(() => vi.fn());
const grabMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced: searchEnhancedMock }))
}));

vi.mock('#lib/server/downloads/GrabService.js', () => ({
	grabService: { grab: grabMock }
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getMovieSearchTitles: vi.fn().mockResolvedValue([]),
	getSeriesSearchTitles: vi.fn().mockResolvedValue([])
}));

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {}
	}),
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn()
	}
}));

const { MonitoringSearchService } = await import('./MonitoringSearchService.js');

const { qualityFilter } = await import('#lib/server/quality/index.js');
const { GrabService } = await vi.importActual<
	typeof import('#lib/server/downloads/GrabService.js')
>('#lib/server/downloads/GrabService.js');

const PROFILE_ID = 'profile-german-format';
const MOVIE_RELEASE = 'Test.Movie.2026.German.DL.1080p.WEB.h264-AAA';
const EPISODE_RELEASE = 'Test.Show.S01E01.German.DL.1080p.WEB.h264-AAA';

/** Media info as the probe stores it for a local file. */
function probed(...languages: string[]) {
	const streams: StreamInventory = {
		container: 'mkv',
		video: null,
		audio: languages.map((language, position) => ({
			index: position + 1,
			codec: 'ac3',
			language,
			default: position === 0,
			forced: false
		})),
		subtitle: []
	};
	return { audioLanguages: languages, streams };
}

const GERMAN_AUDIO: FormatCondition = {
	name: 'German',
	type: 'language',
	language: 'de',
	required: true,
	negate: false
};
const quality = { resolution: '1080p', source: 'webdl', codec: 'h264' };

describe('upgrade search for a file with a disproved audio claim', () => {
	beforeAll(() => {
		testDb.db
			.insert(customFormats)
			.values({
				id: 'format-german',
				name: 'German audio',
				category: 'audio',
				conditions: [GERMAN_AUDIO],
				enabled: true
			})
			.run();
		testDb.db
			.insert(scoringProfiles)
			.values({
				id: PROFILE_ID,
				name: 'German format',
				upgradesAllowed: true,
				minScore: 0,
				minScoreIncrement: 0,
				formatScores: { 'format-german': 500 }
			})
			.run();
		testDb.db
			.insert(languageProfiles)
			.values({
				id: 'profile-de',
				name: 'German',
				audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
				subtitles: [{ tag: 'de', variant: 'regular', accessibility: 'any' }],
				cutoffRank: null,
				minimumScore: 70,
				upgradesAllowed: true
			})
			.run();
		testDb.db
			.insert(languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'profile-de' })
			.onConflictDoUpdate({
				target: languageSettings.id,
				set: { defaultProfileId: 'profile-de' }
			})
			.run();
		testDb.db
			.insert(rootFolders)
			.values([
				{ id: 'rf-movies', name: 'Movies', path: '/movies', mediaType: 'movie' },
				{ id: 'rf-tv', name: 'TV', path: '/tv', mediaType: 'tv' }
			])
			.run();
	});

	afterAll(() => {
		destroyTestDb(testDb);
	});

	beforeEach(() => {
		for (const table of [episodeFiles, episodes, seasons, series, movieFiles, movies]) {
			testDb.db.delete(table).run();
		}
		searchEnhancedMock.mockReset();
		grabMock.mockReset().mockResolvedValue(createGrabResponse());
	});

	function seedMovie(audio: string[], sceneName = MOVIE_RELEASE) {
		testDb.db
			.insert(movies)
			.values({
				id: 'movie-1',
				tmdbId: 1,
				title: 'Test Movie',
				year: 2026,
				path: 'Test Movie (2026)',
				rootFolderId: 'rf-movies',
				scoringProfileId: PROFILE_ID,
				monitored: true,
				hasFile: true
			})
			.run();
		testDb.db
			.insert(movieFiles)
			.values({
				id: 'movie-file-1',
				movieId: 'movie-1',
				relativePath: 'Test Movie (2026).mkv',
				sceneName,
				quality,
				mediaInfo: probed(...audio)
			})
			.run();
	}

	function seedEpisode(audio: string[], sceneName = EPISODE_RELEASE) {
		testDb.db
			.insert(series)
			.values({
				id: 'series-1',
				tmdbId: 2,
				title: 'Test Show',
				path: 'Test Show (2026)',
				rootFolderId: 'rf-tv',
				scoringProfileId: PROFILE_ID,
				monitored: true
			})
			.run();
		testDb.db
			.insert(seasons)
			.values({ id: 'season-1', seriesId: 'series-1', seasonNumber: 1, monitored: true })
			.run();
		testDb.db
			.insert(episodes)
			.values({
				id: 'episode-1',
				seriesId: 'series-1',
				seasonId: 'season-1',
				seasonNumber: 1,
				episodeNumber: 1,
				monitored: true,
				hasFile: true
			})
			.run();
		testDb.db
			.insert(episodeFiles)
			.values({
				id: 'episode-file-1',
				seriesId: 'series-1',
				seasonNumber: 1,
				episodeIds: ['episode-1'],
				relativePath: 'Season 01/Test Show - S01E01.mkv',
				sceneName,
				quality,
				mediaInfo: probed(...audio)
			})
			.run();
	}

	/** Runs the scheduled cutoff-unmet search and returns the grabbed titles. */
	async function search(type: 'movie' | 'tv', candidate: string): Promise<string[]> {
		mockSearchResult(candidate);
		await new MonitoringSearchService().searchForUpgrades({
			cutoffUnmetOnly: true,
			ignoreCooldown: true
		});
		expect(searchEnhancedMock).toHaveBeenCalledTimes(1);
		expect(searchEnhancedMock.mock.calls[0][0].searchType).toBe(type);
		return grabMock.mock.calls.map(([request]) => request.release.title);
	}

	function mockSearchResult(candidate: string) {
		searchEnhancedMock.mockResolvedValue({
			releases: [
				createSearchRelease({
					title: candidate,
					parsed: { resolution: '1080p', source: 'webdl', codec: 'h264' }
				})
			],
			indexerResults: []
		});
	}

	/** What the grab pipeline, the last instance, says about the same candidate. */
	async function pipelineAccepts(
		target:
			| { type: 'movie'; movieId: string }
			| { type: 'episode'; seriesId: string; episodeId: string }
			| { type: 'season'; seriesId: string; seasonNumber: number; episodeIds: string[] },
		candidate: string
	): Promise<boolean> {
		const existingFiles = await (
			new GrabService() as unknown as {
				getExistingFiles: (request: { target: typeof target }) => Promise<never[]>;
			}
		).getExistingFiles({ target });
		const context = makeGrabDecisionContext({
			target,
			existingFiles,
			profile: (await qualityFilter.getProfile(PROFILE_ID))!
		});
		context.release.title = candidate;
		return (await new UpgradeStage().evaluate(context)).accepted;
	}

	const cases = [
		{
			type: 'movie' as const,
			seed: seedMovie,
			target: { type: 'movie' as const, movieId: 'movie-1' },
			same: MOVIE_RELEASE,
			other: 'Test.Movie.2026.German.DL.1080p.WEB.h264-BBB',
			untagged: 'Test.Movie.2026.1080p.WEB.h264-BBB'
		},
		{
			type: 'tv' as const,
			seed: seedEpisode,
			target: { type: 'episode' as const, seriesId: 'series-1', episodeId: 'episode-1' },
			same: EPISODE_RELEASE,
			other: 'Test.Show.S01E01.German.DL.1080p.WEB.h264-BBB',
			untagged: 'Test.Show.S01E01.1080p.WEB.h264-BBB'
		}
	];

	describe.each(cases)('$type', ({ type, seed, target, same, other, untagged }) => {
		it('takes a release in the wanted language over the mislabelled file', async () => {
			seed(['eng']);
			expect(await search(type, other)).toEqual([other]);
			expect(await pipelineAccepts(target, other)).toBe(true);
		});

		it('does so too when the file has the second language of the list', async () => {
			const setLanguages = (languages: string[]) =>
				testDb.db
					.update(languageProfiles)
					.set({ audio: { preferOriginal: false, languages, mode: 'prefer' } })
					.run();
			setLanguages(['de', 'en']);
			try {
				seed(['eng']);
				expect(await search(type, other)).toEqual([other]);
				expect(await pipelineAccepts(target, other)).toBe(true);
			} finally {
				setLanguages(['de']);
			}
		});

		it('does not grab the mislabelled release itself again', async () => {
			seed(['eng']);
			expect(await search(type, same)).toEqual([]);
			expect(await pipelineAccepts(target, same)).toBe(false);
		});

		it.each([
			['separators', (title: string) => title.replace(/[.-]/g, ' ')],
			['a site tag', (title: string) => `${title}[rartv]`]
		])('recognizes the mislabelled release despite %s', async (_label, vary) => {
			seed(['eng']);
			expect(await search(type, vary(same))).toEqual([]);
			expect(await pipelineAccepts(target, vary(same))).toBe(false);
		});

		it.each(['mul', 'mis', 'qaa', 'und'])(
			'does not replace a file whose audio is tagged "%s"',
			async (tag) => {
				seed([tag]);
				expect(await search(type, other)).toEqual([]);
				expect(await pipelineAccepts(target, other)).toBe(false);
			}
		);

		it('reports the score in a dry run that the decision used', async () => {
			seed(['eng']);
			mockSearchResult(other);
			const result = await new MonitoringSearchService().searchForUpgrades({
				cutoffUnmetOnly: true,
				ignoreCooldown: true,
				dryRun: true
			});

			const detail = result.upgradeDetails![0];
			expect(grabMock).not.toHaveBeenCalled();
			expect(detail.wouldGrab).toBe(true);
			expect(detail.bestCandidate!.improvement).toBe(500);
			expect(detail.existingFile.score).toBe(detail.bestCandidate!.score - 500);
		});

		it('does not take a release that does not claim the language', async () => {
			seed(['eng']);
			expect(await search(type, untagged)).toEqual([]);
			expect(await pipelineAccepts(target, untagged)).toBe(false);
		});

		it.each(['Eng.Subs', 'Subtitulado', 'Untertitel'])(
			'keeps the title of a file whose claim is doubtful (%s), so two of them cannot alternate',
			async (subtitles) => {
				seed(['eng'], same.replace('.WEB', `.${subtitles}.WEB`));
				expect(await search(type, other)).toEqual([]);
				expect(await pipelineAccepts(target, other)).toBe(false);
			}
		);

		it('compares titles as before when the file has the language', async () => {
			seed(['ger', 'eng']);
			expect(await search(type, other)).toEqual([]);
			expect(await pipelineAccepts(target, other)).toBe(false);
		});
	});

	describe('a file from a season pack', () => {
		const pack = 'Test.Show.S01.German.DL.1080p.WEB.h264-AAA';
		const otherPack = 'Test.Show.S01.German.DL.1080p.WEB.h264-BBB';
		const targets = [
			{ type: 'episode' as const, seriesId: 'series-1', episodeId: 'episode-1' },
			{
				type: 'season' as const,
				seriesId: 'series-1',
				seasonNumber: 1,
				episodeIds: ['episode-1']
			}
		];

		it.each(targets)('is replaced by another pack, not by its own ($type)', async (target) => {
			seedEpisode(['eng'], pack);
			expect(await pipelineAccepts(target, otherPack)).toBe(true);
			expect(await pipelineAccepts(target, pack)).toBe(false);
		});
	});
});
