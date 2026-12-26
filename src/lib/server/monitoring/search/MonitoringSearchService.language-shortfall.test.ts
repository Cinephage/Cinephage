/**
 * Upgrade searches for a file whose release title claims an audio language the
 * probe disproves: the item stays wanted, and a release in the wanted language
 * counts as an upgrade although both titles claim the same.
 *
 * Real in-memory DB, specifications and scoring; only the external
 * collaborators are mocked.
 */
import {
	describe,
	it,
	expect,
	vi,
	beforeAll,
	afterAll,
	afterEach,
	beforeEach,
	type MockInstance
} from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import {
	acquisitionIntents,
	acquisitionReservations,
	blocklist,
	customFormats,
	downloadHistory,
	episodeFiles,
	episodes,
	languageProfiles,
	languageSettings,
	movieFiles,
	movies,
	requests,
	rootFolders,
	scoringProfiles,
	seasons,
	series,
	user
} from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import type { FormatCondition } from '#lib/server/scoring/types.js';
import type { StreamInventory } from '#lib/types/playback.js';
import type { GrabRequest } from '#lib/server/downloads/grab-types.js';
import { UpgradeStage } from '#lib/server/filters/stages/grab/UpgradeStage.js';
import { createTestUser } from '../../../../test/fixtures/auth.js';
import { makeGrabDecisionContext } from '../../../../test/fixtures/filters.js';
import { createSearchRelease, createGrabResponse } from '../../../../test/fixtures/releases.js';

const testDb: TestDatabase = createTestDb();

// Real DB backing the service and the resolver.
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const searchEnhancedMock = vi.hoisted(() => vi.fn());
const grabMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced: searchEnhancedMock }))
}));

vi.mock('#lib/server/downloads/GrabService.js', () => ({
	grabService: {
		grab: grabMock,
		// A dry run has to come to the decision that the grab would make.
		preview: (request: GrabRequest) => new GrabService().preview(request)
	}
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

const { setDefaultAcquisitionProtocol } = await import('#lib/server/settings/acquisition.js');
const { qualityFilter } = await import('#lib/server/quality/index.js');
const { GrabService } = await vi.importActual<
	typeof import('#lib/server/downloads/GrabService.js')
>('#lib/server/downloads/GrabService.js');

const PROFILE_ID = 'profile-german-format';
const PLAIN_PROFILE_ID = 'profile-without-languages';
const MIXED_PROFILE_ID = 'profile-language-worth-a-source';
const ENGLISH_PROFILE_ID = 'profile-english-format';
const MOVIE_RELEASE = 'Test.Movie.2026.German.DL.1080p.WEB.DD5.1.h264-AAA';
const EPISODE_RELEASE = 'Test.Show.S01E01.German.DL.1080p.WEB.DD5.1.h264-AAA';

/** Media info as the probe stores it for a local file. */
function probed(...languages: string[]) {
	const streams: StreamInventory = {
		container: 'mkv',
		video: null,
		audio: languages.map((language, position) => ({
			index: position + 1,
			codec: 'ac3',
			channels: 6,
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
const ENGLISH_AUDIO: FormatCondition = {
	name: 'English',
	type: 'language',
	language: 'en',
	required: true,
	negate: false
};
const SIZE = 2_000_000_000;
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
			.insert(customFormats)
			.values({
				id: 'format-english',
				name: 'English audio',
				category: 'audio',
				conditions: [ENGLISH_AUDIO],
				enabled: true
			})
			.run();
		testDb.db
			.insert(scoringProfiles)
			.values({
				id: ENGLISH_PROFILE_ID,
				name: 'English is worth more than a better source',
				upgradesAllowed: true,
				minScore: 0,
				minScoreIncrement: 50,
				formatScores: {
					'format-english': 300,
					'source-webrip': 300,
					'source-webdl': 300,
					'source-hdtv': 100
				}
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
			.insert(scoringProfiles)
			.values({
				id: PLAIN_PROFILE_ID,
				name: 'No languages',
				upgradesAllowed: true,
				minScore: 0,
				minScoreIncrement: 50,
				formatScores: {
					// Not worth more than 1080p, so only the language decides between them.
					'resolution-2160p': 1000,
					'resolution-1080p': 1000,
					'resolution-720p': 500,
					'source-webdl': 300,
					'source-webrip': 300,
					'source-hdtv': 100,
					proper: 20
				}
			})
			.run();
		testDb.db
			.insert(scoringProfiles)
			.values({
				id: MIXED_PROFILE_ID,
				name: 'German is worth as much as a better source',
				upgradesAllowed: true,
				minScore: 0,
				minScoreIncrement: 50,
				formatScores: {
					'format-german': 200,
					'source-webrip': 300,
					'source-webdl': 300,
					'source-hdtv': 100
				}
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
		for (const table of [
			blocklist,
			downloadHistory,
			episodeFiles,
			episodes,
			seasons,
			series,
			movieFiles,
			movies
		]) {
			testDb.db.delete(table).run();
		}
		profileId = PROFILE_ID;
		searchEnhancedMock.mockReset();
		grabMock.mockReset().mockResolvedValue(createGrabResponse());
	});

	let profileId = PROFILE_ID;

	function setLanguages(languages: string[], audio: { requireAll?: boolean } = {}) {
		testDb.db
			.update(languageProfiles)
			.set({ audio: { preferOriginal: false, languages, mode: 'prefer', ...audio } })
			.run();
	}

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
				scoringProfileId: profileId,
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
				size: SIZE,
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
				scoringProfileId: profileId,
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
				size: SIZE,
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
		candidate: string,
		options: Partial<GrabRequest['options']> = {},
		release: Partial<GrabRequest['release']> = {}
	): Promise<boolean> {
		const request = {
			target,
			release: { title: candidate, size: SIZE, protocol: 'usenet', ...release },
			options: { isAutomatic: true, ...options }
		} as GrabRequest;
		const existingFiles = await (
			new GrabService() as unknown as {
				getExistingFiles: (request: GrabRequest) => Promise<never[]>;
			}
		).getExistingFiles(request);
		const context = makeGrabDecisionContext({
			target,
			existingFiles,
			profile: (await qualityFilter.getProfile(profileId))!
		});
		context.release = request.release;
		Object.assign(context.options, options);
		return (await new UpgradeStage().evaluate(context)).accepted;
	}

	const cases = [
		{
			type: 'movie' as const,
			seed: seedMovie,
			target: { type: 'movie' as const, movieId: 'movie-1' },
			same: MOVIE_RELEASE,
			other: 'Test.Movie.2026.German.DL.1080p.WEB.DD5.1.h264-BBB',
			untagged: 'Test.Movie.2026.1080p.WEB.DD5.1.h264-BBB'
		},
		{
			type: 'tv' as const,
			seed: seedEpisode,
			target: { type: 'episode' as const, seriesId: 'series-1', episodeId: 'episode-1' },
			same: EPISODE_RELEASE,
			other: 'Test.Show.S01E01.German.DL.1080p.WEB.DD5.1.h264-BBB',
			untagged: 'Test.Show.S01E01.1080p.WEB.DD5.1.h264-BBB'
		}
	];

	describe.each(cases)('$type', ({ type, seed, target, same, other, untagged }) => {
		it('takes a release in the wanted language over the mislabelled file', async () => {
			seed(['eng']);
			expect(await search(type, other)).toEqual([other]);
			expect(await pipelineAccepts(target, other)).toBe(true);
		});

		it('does so too when the file has the second language of the list', async () => {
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

		it.each(['German.Eng.Subs', 'German.DL.Eng.Subs', 'German.Subbed'])(
			'takes no release of equal quality over a file that names the language itself (%s)',
			async (tags) => {
				profileId = PLAIN_PROFILE_ID;
				const named = untagged.replace('.1080p', `.${tags}.1080p`);
				seed(['eng'], named);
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

	describe.each(cases)('$type, quality profile without languages', (testCase) => {
		const { type, seed, target, same, other, untagged } = testCase;
		const honest = untagged.replace('BBB', 'AAA');

		beforeEach(() => {
			profileId = PLAIN_PROFILE_ID;
		});
		afterEach(() => {
			setLanguages(['de']);
		});

		async function expectTaken(candidate: string, taken: boolean) {
			expect(await search(type, candidate)).toEqual(taken ? [candidate] : []);
			expect(await pipelineAccepts(target, candidate)).toBe(taken);
		}

		it('takes a release of equal quality with the language', async () => {
			seed(['eng'], honest);
			await expectTaken(other, true);
		});

		// A lying title, or a German file whose track has no language element.
		it('takes none over a file whose own title claims the language', async () => {
			seed(['eng'], same);
			await expectTaken(other, false);
		});

		it('takes one over a single English track that nothing else speaks against', async () => {
			// A stated limit: a German track without a tag looks the same as this.
			seed(['eng'], honest);
			await expectTaken(other, true);
		});

		it('does not alternate between two lying releases once nothing remembers them', async () => {
			seed(['eng'], honest);
			await expectTaken(same, true);
			// `same` was imported and lied; history and blocklist are empty.
			testDb.db.update(movieFiles).set({ sceneName: same }).run();
			testDb.db.update(episodeFiles).set({ sceneName: same }).run();
			searchEnhancedMock.mockClear();
			grabMock.mockClear();
			await expectTaken(other, false);
		});

		it.each([
			['a grab the user picked', { isAutomatic: false }, {}],
			['a debrid download', { acquisitionProtocol: 'debrid' }, { protocol: 'torrent' }],
			['a streamed NZB', { streamUsenet: true }, {}],
			['a search that took enough of them', { ignoreAudioGap: 'enough' }, {}]
		] as Array<[string, Partial<GrabRequest['options']>, Partial<GrabRequest['release']>]>)(
			'leaves %s to the score',
			async (_label, options, release) => {
				seed(['eng'], honest);
				expect(await pipelineAccepts(target, other)).toBe(true);
				expect(await pipelineAccepts(target, other, {}, { protocol: 'torrent' })).toBe(true);
				expect(await pipelineAccepts(target, other, options, release)).toBe(false);
			}
		);

		it.each([
			['fewer audio channels', other.replace('DD5.1', 'DD2.0'), SIZE],
			['less than half the size', other, SIZE / 3],
			['a line dub', other.replace('.DL', '.LD'), SIZE]
		])('does not take one with %s', async (_label, candidate, size) => {
			seed(['eng'], honest);
			expect(await pipelineAccepts(target, candidate, {}, { size })).toBe(false);
		});

		it('does not take a release that is blocklisted for good, from any indexer', async () => {
			seed(['eng'], honest);
			const entry = {
				title: other,
				sourceTitle: other,
				reason: 'bad_release' as const,
				movieId: type === 'movie' ? 'movie-1' : null,
				seriesId: type === 'tv' ? 'series-1' : null
			};
			testDb.db.insert(blocklist).values(entry).run();
			expect(await pipelineAccepts(target, other)).toBe(false);
			expect(await pipelineAccepts(target, other.replace(/[.-]/g, ' '))).toBe(false);
			testDb.db.update(blocklist).set({ expiresAt: '2020-01-01T00:00:00.000Z' }).run();
			expect(await pipelineAccepts(target, other)).toBe(true);
		});

		it('does not take one that does not claim the language', async () => {
			seed(['eng'], honest);
			await expectTaken(untagged, false);
		});

		it.each([
			['source', 'WEB', 'HDTV'],
			['resolution', '1080p', '720p']
		])('does not take one with the language and a worse %s', async (_label, from, to) => {
			seed(['eng'], honest);
			await expectTaken(other.replace(from, to), false);
		});

		it('does not let the points for the language pay for a worse source', async () => {
			profileId = MIXED_PROFILE_ID;
			seed(['eng'], honest);
			await expectTaken(other.replace('WEB', 'HDTV'), false);
			expect(await pipelineAccepts(target, other)).toBe(true);
		});

		it('changes nothing for a file that has the language', async () => {
			seed(['ger'], honest);
			await expectTaken(other, false);
		});

		it.each([[['eng', 'und']], [['mul']], [[]]])(
			'changes nothing for a file whose audio is not settled (%j)',
			async (audio) => {
				seed(audio, honest);
				await expectTaken(other, false);
			}
		);

		it.each([PLAIN_PROFILE_ID, ENGLISH_PROFILE_ID])(
			'changes nothing for a file that cannot be probed (%s)',
			async (id) => {
				profileId = id;
				seed([], honest);
				testDb.db.update(movieFiles).set({ mediaInfo: null }).run();
				testDb.db.update(episodeFiles).set({ mediaInfo: null }).run();
				const claimsBoth = other.replace('.DL', '.English');
				await expectTaken(claimsBoth, false);
				expect(await pipelineAccepts(target, other)).toBe(false);
			}
		);

		it('compares the rest without the points for the probed language', async () => {
			profileId = ENGLISH_PROFILE_ID;
			seed(['eng'], honest);
			const claimsBoth = other.replace('.DL', '.English');
			await expectTaken(claimsBoth, true);
			expect(await pipelineAccepts(target, claimsBoth.replace('WEB', 'HDTV'))).toBe(false);
			// The total must not be lower: this profile wants to keep English.
			expect(await pipelineAccepts(target, other)).toBe(false);
		});

		it('follows the order of the list', async () => {
			setLanguages(['en', 'de']);
			seed(['eng'], honest);
			await expectTaken(other, false);
			setLanguages(['de', 'en']);
			expect(await pipelineAccepts(target, other)).toBe(true);
		});

		it('needs a title that keeps the other languages when all are required', async () => {
			setLanguages(['de', 'en'], { requireAll: true });
			seed(['eng'], honest);
			await expectTaken(other, false);
			expect(await pipelineAccepts(target, other.replace('.DL', '.English'))).toBe(true);
			expect(await pipelineAccepts(target, other.replace('.DL', '.MULTi'))).toBe(true);
		});

		it('does not take a release a second time that was imported before', async () => {
			seed(['eng'], honest);
			testDb.db
				.insert(downloadHistory)
				.values({
					title: other,
					status: 'imported',
					movieId: type === 'movie' ? 'movie-1' : null,
					seriesId: type === 'tv' ? 'series-1' : null
				})
				.run();
			await expectTaken(other, false);
			expect(await pipelineAccepts(target, other.replace('BBB', 'CCC'))).toBe(true);
		});
	});

	describe.each(cases)('$type, under the ceiling of an open request', (testCase) => {
		const { type, seed, other, untagged } = testCase;
		const above = other.replace('1080p', '2160p');
		interface RoutesGrab {
			routeByProtocol: () => Promise<{ success: boolean }>;
		}
		let routed: MockInstance<RoutesGrab['routeByProtocol']>;

		beforeEach(() => {
			profileId = PLAIN_PROFILE_ID;
			setDefaultAcquisitionProtocol('torrent');
			testDb.db.delete(acquisitionReservations).run();
			testDb.db.delete(acquisitionIntents).run();
			seed(['eng'], untagged);
			// The real grab, up to the point where it would talk to a client.
			routed = vi
				.spyOn(GrabService.prototype as never as RoutesGrab, 'routeByProtocol')
				.mockResolvedValue({ success: true });
			grabMock.mockImplementation((request: GrabRequest) => new GrabService().grab(request));
			searchEnhancedMock.mockResolvedValue({
				releases: [above, other].map((title, index) =>
					createSearchRelease({
						title,
						size: SIZE,
						infoHash: String(index).repeat(40),
						parsed: { resolution: index ? '1080p' : '2160p', source: 'webdl', codec: 'h264' }
					})
				),
				indexerResults: []
			});
		});
		afterEach(() => {
			routed.mockRestore();
			testDb.db.delete(requests).run();
			testDb.db.delete(user).run();
		});
		function limitTo1080p() {
			testDb.db
				.insert(user)
				.values(createTestUser({ id: 'viewer', username: 'viewer', email: 'viewer@test.local' }))
				.run();
			testDb.db.update(movies).set({ added: '2020-01-01T00:00:00.000Z' }).run();
			testDb.db.update(series).set({ added: '2020-01-01T00:00:00.000Z' }).run();
			testDb.db
				.insert(requests)
				.values({
					requestedBy: 'viewer',
					mediaType: type,
					tmdbId: type === 'movie' ? 1 : 2,
					title: 'Test',
					movieId: type === 'movie' ? 'movie-1' : null,
					seriesId: type === 'tv' ? 'series-1' : null,
					seasons: type === 'tv' ? [1] : null,
					status: 'approved',
					decidedAt: '2020-02-01T00:00:00.000Z',
					maxResolution: '1080p'
				})
				.run();
		}

		const run = (dryRun: boolean) =>
			new MonitoringSearchService().searchForUpgrades({
				cutoffUnmetOnly: true,
				ignoreCooldown: true,
				dryRun
			});

		it.each([
			[false, above],
			[true, other]
		])('grabs the best release within it (ceiling: %s)', async (limited, taken) => {
			if (limited) limitTo1080p();
			const { items } = await run(false);
			expect(items.map((item) => item.grabbedRelease)).toEqual([taken]);
			expect(routed).toHaveBeenCalledTimes(1);
			const intents = testDb.db.select().from(acquisitionIntents).all();
			expect(intents.map((intent) => intent.releaseTitle)).toEqual([taken]);
			expect(intents[0].decision?.takenForLanguages).toEqual(['de']);
		});

		it.each([
			[false, above],
			[true, other]
		])('names the same release in a dry run (ceiling: %s)', async (limited, taken) => {
			if (limited) limitTo1080p();
			const { items, upgradeDetails } = await run(true);
			expect(items.map((item) => item.grabbedRelease)).toEqual([taken]);
			expect(upgradeDetails![0].reason).toBe('Upgrade accepted for its German audio - would grab');
			expect(routed).not.toHaveBeenCalled();
		});
	});

	describe('a dry run', () => {
		const pack = 'Test.Show.S01.German.DL.1080p.WEB.DD5.1.h264-BBB';
		const [movie, episode] = cases;

		async function dryRun(...candidates: Array<Parameters<typeof createSearchRelease>[0]>) {
			searchEnhancedMock.mockResolvedValue({
				releases: candidates.map((candidate) =>
					createSearchRelease({
						size: SIZE,
						parsed: { resolution: '1080p', source: 'webdl', codec: 'h264' },
						...candidate
					})
				),
				indexerResults: []
			});
			const result = await new MonitoringSearchService().searchForUpgrades({
				cutoffUnmetOnly: true,
				ignoreCooldown: true,
				dryRun: true
			});
			expect(grabMock).not.toHaveBeenCalled();
			return result.upgradeDetails!;
		}

		beforeEach(() => {
			profileId = PLAIN_PROFILE_ID;
			setDefaultAcquisitionProtocol('torrent');
		});

		it.each(cases)('names the language it would take a release for ($type)', async (testCase) => {
			testCase.seed(['eng'], testCase.untagged);
			const [detail] = await dryRun({ title: testCase.other });
			expect(detail).toMatchObject({
				wouldGrab: true,
				reason: 'Upgrade accepted for its German audio - would grab'
			});
		});

		it.each(cases)('does not promise what debrid would refuse ($type)', async (testCase) => {
			setDefaultAcquisitionProtocol('debrid');
			testCase.seed(['eng'], testCase.untagged);
			const [detail] = await dryRun({ title: testCase.other, protocol: 'torrent' });
			expect(detail.wouldGrab).toBe(false);
			expect(detail.reason).toContain('the audio of a debrid download is not checked');
			const [usenet] = await dryRun({ title: testCase.other, protocol: 'usenet' });
			expect(usenet.wouldGrab).toBe(true);
		});

		it('still finds an upgrade by score behind a refused swap for the language', async () => {
			setDefaultAcquisitionProtocol('debrid');
			movie.seed(['eng'], movie.untagged);
			testDb.db
				.update(movieFiles)
				.set({ quality: { ...quality, source: 'hdtv' } })
				.run();
			const [detail] = await dryRun(
				{ title: movie.other.replace('WEB', 'HDTV'), protocol: 'torrent' },
				{ title: movie.untagged, protocol: 'torrent' }
			);
			expect(detail).toMatchObject({ wouldGrab: true, reason: 'Upgrade accepted - would grab' });
		});

		it('judges a pack by every file it would replace', async () => {
			episode.seed(['eng'], episode.untagged);
			const add = (number: number, audio: string) => {
				testDb.db
					.insert(episodes)
					.values({
						id: `episode-${number}`,
						seriesId: 'series-1',
						seasonId: 'season-1',
						seasonNumber: 1,
						episodeNumber: number,
						monitored: false,
						hasFile: true
					})
					.run();
				testDb.db
					.insert(episodeFiles)
					.values({
						id: `file-${number}`,
						seriesId: 'series-1',
						seasonNumber: 1,
						episodeIds: [`episode-${number}`],
						relativePath: `Season 01/E0${number}.mkv`,
						sceneName: episode.untagged.replace('E01', `E0${number}`),
						quality,
						size: SIZE,
						mediaInfo: probed(audio)
					})
					.run();
			};
			const release = {
				title: pack,
				size: SIZE * 2,
				parsed: {
					resolution: '1080p' as const,
					source: 'webdl' as const,
					codec: 'h264' as const,
					episode: { season: 1, seasons: [1], isSeasonPack: true }
				}
			};
			testDb.db.update(episodes).set({ airDate: '2026-01-01' }).run();
			add(2, 'ger');
			testDb.db.update(episodes).set({ airDate: '2026-01-01' }).run();
			const [refused] = await dryRun(release as never);
			expect(refused.wouldGrab).toBe(false);
			expect(refused.reason).toContain('Not enough episodes benefit');
			testDb.db
				.update(episodeFiles)
				.set({ mediaInfo: probed('eng') })
				.run();
			const [taken] = await dryRun(release as never);
			expect(taken.wouldGrab).toBe(true);
			// Not aired yet, so the grab does not ask for it, but it has a file.
			add(3, 'eng');
			const [covered] = await dryRun(release as never);
			expect(covered.wouldGrab).toBe(false);
			expect(covered.reason).toContain('it would replace files of other episodes');
		});
	});

	it('leaves the rule to the upgrade searches, which have the limit', async () => {
		const service = new MonitoringSearchService() as unknown as {
			grabRelease: (release: object, options: object) => Promise<unknown>;
		};
		const release = createSearchRelease({ title: cases[0].other });
		const options = { mediaType: 'movie', movieId: 'movie-1' };
		await service.grabRelease(release, { ...options, grabReason: 'missing' });
		await service.grabRelease(release, {
			...options,
			grabReason: 'upgrade',
			languageGrabs: { left: 1 }
		});
		const [missing, upgrade] = grabMock.mock.calls.map(([request]) => request.options);
		expect(missing.ignoreAudioGap).toBe('only upgrade searches do that');
		expect(upgrade.ignoreAudioGap).toBeUndefined();
	});

	it('offers the release with the language when the best one of a bucket is no upgrade', async () => {
		profileId = PLAIN_PROFILE_ID;
		seedMovie(['eng'], 'Test.Movie.2026.1080p.WEB.DD5.1.h264-AAA');
		testDb.db
			.update(movies)
			.set({ desiredQualities: ['1080p', '2160p'] })
			.run();
		const titles = [
			'Test.Movie.2026.1080p.WEB.DD5.1.h264-BBB',
			'Test.Movie.2026.German.DL.1080p.WEB.DD5.1.h264-CCC'
		];
		searchEnhancedMock.mockResolvedValue({
			releases: titles.map((title) => createSearchRelease({ title })),
			indexerResults: []
		});
		grabMock.mockResolvedValueOnce({
			success: false,
			decision: { rejectionType: 'not_upgrade', reason: 'Not an upgrade' }
		});

		const result = await new MonitoringSearchService().searchForUpgrades({
			cutoffUnmetOnly: true,
			ignoreCooldown: true
		});

		expect(grabMock.mock.calls.map(([request]) => request.release.title)).toEqual(titles);
		expect(result.items.map((item) => item.grabbedRelease)).toEqual([titles[1]]);
	});

	it('replaces a movie only if every file that goes lacks the language', async () => {
		profileId = PLAIN_PROFILE_ID;
		const target = { type: 'movie' as const, movieId: 'movie-1' };
		const candidate = 'Test.Movie.2026.German.DL.1080p.WEB.DD5.1.h264-BBB';
		const sceneName = 'Test.Movie.2026.1080p.WEB.DD5.1.h264-AAA';
		seedMovie(['eng'], sceneName);
		const second = {
			movieId: 'movie-1',
			relativePath: 'Second.mkv',
			sceneName,
			quality,
			size: SIZE
		};
		testDb.db
			.insert(movieFiles)
			.values({ ...second, id: 'second', mediaInfo: probed('ger', 'eng') })
			.run();
		expect(await pipelineAccepts(target, candidate)).toBe(false);
		testDb.db.delete(movieFiles).where(eq(movieFiles.id, 'second')).run();
		testDb.db
			.insert(movieFiles)
			.values({ ...second, id: 'third', mediaInfo: probed('eng') })
			.run();
		expect(await pipelineAccepts(target, candidate)).toBe(true);
		// Same language, but this one scores higher than the release.
		testDb.db
			.update(movieFiles)
			.set({ sceneName: sceneName.replace('1080p', 'PROPER.1080p') })
			.where(eq(movieFiles.id, 'third'))
			.run();
		expect(await pipelineAccepts(target, candidate)).toBe(false);
	});

	it('leaves the buckets of a movie without a language list alone', async () => {
		profileId = PLAIN_PROFILE_ID;
		setLanguages([]);
		try {
			seedMovie(['eng'], 'Test.Movie.2026.1080p.WEB.DD5.1.h264-AAA');
			testDb.db
				.update(movies)
				.set({ desiredQualities: ['1080p', '2160p'] })
				.run();
			const titles = ['1080p', 'German.DL.1080p'].map(
				(tags) => `Test.Movie.2026.${tags}.WEB.DD5.1.h264-BBB`
			);
			searchEnhancedMock.mockResolvedValue({
				releases: titles.map((title) => createSearchRelease({ title })),
				indexerResults: []
			});
			grabMock.mockResolvedValue({
				success: false,
				decision: { rejectionType: 'not_upgrade', reason: 'Not an upgrade' }
			});
			await new MonitoringSearchService().searchForUpgrades({ ignoreCooldown: true });
			expect(grabMock.mock.calls.map(([request]) => request.release.title)).toEqual([titles[0]]);
		} finally {
			setLanguages(['de']);
		}
	});

	it('goes on to a better release when the grab refuses the swap for the language', async () => {
		profileId = PLAIN_PROFILE_ID;
		seedMovie(['eng'], 'Test.Movie.2026.1080p.WEB.DD5.1.h264-AAA');
		testDb.db
			.update(movieFiles)
			.set({ quality: { ...quality, source: 'hdtv' } })
			.run();
		const titles = [
			'Test.Movie.2026.German.DL.1080p.HDTV.DD5.1.h264-BBB',
			'Test.Movie.2026.1080p.WEB.DD5.1.h264-CCC'
		];
		searchEnhancedMock.mockResolvedValue({
			releases: titles.map((title) => createSearchRelease({ title })),
			indexerResults: []
		});
		grabMock.mockResolvedValueOnce({
			success: false,
			decision: { rejectionType: 'not_upgrade', reason: 'Not an upgrade' }
		});
		await new MonitoringSearchService().searchForUpgrades({ ignoreCooldown: true });
		expect(grabMock.mock.calls.map(([request]) => request.release.title)).toEqual(titles);
	});

	it('takes a limited number of releases for the language in one search', async () => {
		profileId = PLAIN_PROFILE_ID;
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			// The file of movie 12 has a worse source: that one is an upgrade by score.
			const count = 14;
			for (let index = 0; index < count; index++) {
				testDb.db
					.insert(movies)
					.values({
						id: `movie-${index}`,
						tmdbId: 100 + index,
						title: `Movie ${index}`,
						path: `Movie ${index}`,
						rootFolderId: 'rf-movies',
						scoringProfileId: profileId,
						monitored: true,
						hasFile: true,
						desiredQualities: index % 2 ? ['1080p', '2160p'] : null
					})
					.run();
				testDb.db
					.insert(movieFiles)
					.values({
						movieId: `movie-${index}`,
						relativePath: 'File.mkv',
						sceneName: `Movie.${index}.2026.1080p.${index === 12 ? 'HDTV' : 'WEB'}.DD5.1.h264-AAA`,
						quality: { ...quality, source: index === 12 ? 'hdtv' : 'webdl' },
						size: SIZE,
						mediaInfo: probed('eng')
					})
					.run();
			}
			searchEnhancedMock.mockImplementation(async ({ query }: { query: string }) => ({
				releases: [
					createSearchRelease({
						title: `${query.replace(' ', '.')}.2026.German.DL.1080p.WEB.DD5.1.h264-BBB`
					})
				],
				indexerResults: []
			}));
			// The real decision, as the grab would make it.
			const decisions: Array<[string, boolean]> = [];
			grabMock.mockImplementation(async ({ target, release, options }: GrabRequest) => {
				const isForLanguage =
					release.title.includes('Movie.12.') === false && !options.ignoreAudioGap;
				const accepted = await pipelineAccepts(target as never, release.title, options);
				decisions.push([(target as { movieId: string }).movieId, accepted]);
				// Held back by a delay profile counts like a download.
				const held = decisions.length === 1;
				return {
					success: accepted && !held,
					decision: {
						takenForLanguages: accepted && isForLanguage ? ['de'] : undefined,
						rejectionType: held ? 'pending_delay' : accepted ? undefined : 'not_upgrade'
					}
				};
			});

			const runSearch = async (dryRun = false) => {
				let done = false;
				const search = new MonitoringSearchService()
					.searchForUpgrades({ ignoreCooldown: true, dryRun })
					.finally(() => (done = true));
				while (!done) {
					await new Promise((resolve) => setImmediate(resolve));
					vi.advanceTimersByTime(1000);
				}
				return search;
			};
			const run = async () => {
				await runSearch();
				return decisions.splice(0).flatMap(([movie, accepted]) => (accepted ? [movie] : []));
			};

			const preview = (await runSearch(true)).upgradeDetails!;
			expect(preview).toHaveLength(count);
			const refused = preview.filter((detail) => !detail.wouldGrab);
			expect(refused).toHaveLength(count - 11);
			for (const { reason } of refused) {
				expect(reason).toContain('this search has already taken 10 releases for one');
			}
			expect(decisions).toEqual([]);

			const first = await run();
			expect(first.filter((movie) => movie !== 'movie-12')).toHaveLength(10);
			expect(first).toContain('movie-12');

			// The taken ones have the language now; the next search takes the rest.
			for (const movie of first) {
				testDb.db
					.update(movieFiles)
					.set({ mediaInfo: probed('ger'), quality, sceneName: 'Movie.1080p.WEB.h264-BBB' })
					.where(eq(movieFiles.movieId, movie))
					.run();
			}
			expect(await run()).toHaveLength(count - first.length);
		} finally {
			vi.useRealTimers();
		}
	}, 30_000);

	describe('a pack over several files', () => {
		const pack = 'Test.Show.S01.German.DL.1080p.WEB.DD5.1.h264-BBB';
		const english = {
			sceneName: 'Test.Show.S01.1080p.WEB.DD5.1.h264-AAA',
			quality,
			size: SIZE,
			mediaInfo: probed('eng')
		};
		const target = (...numbers: number[]) => ({
			type: 'season' as const,
			seriesId: 'series-1',
			seasonNumber: 1,
			episodeIds: numbers.map((number) => `episode-${number}`)
		});

		/** Replaces the seeded file; one file per episode, null for none. */
		function seedSeason(files: Array<Partial<typeof episodeFiles.$inferInsert> | null>) {
			profileId = PLAIN_PROFILE_ID;
			seedEpisode(['eng'], english.sceneName);
			testDb.db.delete(episodeFiles).run();
			for (const [index, file] of files.entries()) {
				const id = `episode-${index + 1}`;
				if (index > 0) {
					testDb.db
						.insert(episodes)
						.values({
							id,
							seriesId: 'series-1',
							seasonId: 'season-1',
							seasonNumber: 1,
							episodeNumber: index + 1,
							hasFile: file !== null
						})
						.run();
				}
				if (!file) continue;
				testDb.db
					.insert(episodeFiles)
					.values({
						seriesId: 'series-1',
						seasonNumber: 1,
						episodeIds: [id],
						relativePath: `Season 01/E0${index + 1}.mkv`,
						...english,
						...file
					})
					.run();
			}
		}
		const accepts = (episodeNumbers: number[], title = pack, episodes = episodeNumbers.length) =>
			pipelineAccepts(target(...episodeNumbers), title, {}, { size: SIZE * episodes });

		it('is taken when every file lacks the language', async () => {
			seedSeason([{}, {}, {}, {}, {}]);
			expect(await accepts([1, 2, 3, 4, 5])).toBe(true);
			expect(await accepts([1, 2, 3, 4, 5], pack, 2)).toBe(false);
		});

		it('is not taken when it would replace better files with the language', async () => {
			const remux = {
				sceneName: 'Test.Show.S01.German.DL.2160p.BluRay.REMUX.DTS-HD.MA.5.1.h265-AAA',
				quality: { resolution: '2160p', source: 'remux', codec: 'h265' },
				mediaInfo: probed('ger', 'eng')
			};
			seedSeason([{}, {}, {}, remux, remux]);
			expect(await accepts([1, 2, 3, 4, 5])).toBe(false);
			// Nor when the grab is only for the others.
			expect(await accepts([1, 2, 3])).toBe(false);
			expect(await accepts([1], 'Test.Show.S01E01E04.German.DL.1080p.WEB.DD5.1.h264-BBB')).toBe(
				false
			);
			expect(await accepts([1], 'Test.Show.S01E01.German.DL.1080p.WEB.DD5.1.h264-BBB')).toBe(true);
		});

		it.each<[string, Partial<typeof episodeFiles.$inferInsert>]>([
			['has the language', { mediaInfo: probed('ger') }],
			['was never probed', { mediaInfo: null }],
			['has a higher resolution', { quality: { ...quality, resolution: '2160p' } }],
			['has a better source', { quality: { ...quality, source: 'bluray' } }],
			['covers an episode of another season', { episodeIds: ['episode-1', 'elsewhere'] }]
		])('is not taken when one file %s', async (_label, file) => {
			seedSeason([file, {}, {}, {}, {}]);
			expect(await accepts([1, 2, 3, 4, 5])).toBe(false);
		});

		it('may fill gaps in the season as well', async () => {
			seedSeason([{}, {}, {}, null]);
			expect(await accepts([1, 2, 3, 4])).toBe(true);
		});
	});

	describe('a file from a season pack', () => {
		const pack = 'Test.Show.S01.German.DL.1080p.WEB.DD5.1.h264-AAA';
		const otherPack = 'Test.Show.S01.German.DL.1080p.WEB.DD5.1.h264-BBB';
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

		it.each(targets)('is replaced by one of equal quality once ($type)', async (target) => {
			profileId = PLAIN_PROFILE_ID;
			seedEpisode(['eng'], pack.replace('.German.DL', ''));
			expect(await pipelineAccepts(target, otherPack)).toBe(true);
			testDb.db
				.insert(downloadHistory)
				.values({ title: otherPack, status: 'imported', seriesId: 'series-1' })
				.run();
			expect(await pipelineAccepts(target, otherPack)).toBe(false);
		});
	});
});
