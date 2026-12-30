/**
 * Upgrades over library files that were never probed: the search, the dry run
 * and the grab decision, with a real database and scoring. Only ffprobe, the
 * indexers and the download are stubs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { clearTestDb, createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	customFormats,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	rootFolders,
	scoringProfiles,
	seasons,
	series
} from '#lib/server/db/schema.js';
import { BANNED_SCORE, type FormatCondition } from '#lib/server/scoring/types.js';
import type { GrabRequest } from '#lib/server/downloads/grab-types.js';
import { makeGrabDecisionContext } from '../../../test/fixtures/filters.js';
import { createGrabResponse, createSearchRelease } from '../../../test/fixtures/releases.js';

const testDb: TestDatabase = createTestDb();
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { extractMediaInfo, searchEnhanced, grab } = vi.hoisted(() => ({
	extractMediaInfo: vi.fn(),
	searchEnhanced: vi.fn(),
	grab: vi.fn()
}));
vi.mock('./media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./media-info.js')>()),
	mediaInfoService: { extractMediaInfo }
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced }))
}));
vi.mock('#lib/server/downloads/GrabService.js', () => ({ grabService: { grab } }));
vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getMovieSearchTitles: vi.fn().mockResolvedValue([]),
	getSeriesSearchTitles: vi.fn().mockResolvedValue([])
}));

const { invalidateRootFolderPathCache } = await import('#lib/server/filesystem/path-guard.js');
const { MonitoringSearchService } =
	await import('#lib/server/monitoring/search/MonitoringSearchService.js');
const { MovieUpgradeableSpecification, EpisodeUpgradeableSpecification } =
	await import('#lib/server/monitoring/specifications/UpgradeableSpecification.js');
const { UpgradeStage } = await import('#lib/server/filters/stages/grab/UpgradeStage.js');
const { qualityFilter } = await import('#lib/server/quality/index.js');
const { GrabService } = await vi.importActual<
	typeof import('#lib/server/downloads/GrabService.js')
>('#lib/server/downloads/GrabService.js');

function probed(...languages: Array<string | undefined>) {
	return {
		audioLanguages: languages.filter((language) => language !== undefined),
		streams: {
			container: 'mkv' as const,
			video: null,
			audio: languages.map((language, index) => ({
				index,
				codec: 'ac3',
				language,
				default: index === 0,
				forced: false
			})),
			subtitle: []
		}
	};
}

const language = (code: string, negate = false): FormatCondition => ({
	name: code,
	type: 'language',
	language: code,
	required: true,
	negate
});
const PROFILE = 'scores-languages';
const PLAIN = 'scores-no-languages';
const PENALTY = 'penalises-not-german';
const BAN = 'bans-not-german';
const BIT = 'wants-german-a-bit';
const COMBINED = 'wants-german-blurays';
const MIXED = 'wants-german-penalises-french';
const MIXED_BAN = 'wants-german-bans-french';
const ACCEPTED = 'accepted-german-from-an-update';

interface FileOptions {
	sceneName?: string;
	name?: string;
	mediaInfo?: ReturnType<typeof probed> | null;
	isPlaceholder?: boolean;
}

describe('upgrades over files that were never probed', () => {
	let dir: string;
	let profileId = PROFILE;
	/** Files by id, so that every test has new ones: failed probes are remembered. */
	let fileIds: string[] = [];

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-compare-'));
	});

	afterAll(() => rm(dir, { recursive: true, force: true }));

	beforeEach(async () => {
		clearTestDb(testDb);
		await testDb.db
			.insert(customFormats)
			.values(
				['de', 'fr', 'multi', 'not-de'].map((code) => ({
					id: `format-${code}`,
					name: code,
					category: 'audio' as const,
					conditions: [language(code.replace('not-', ''), code.startsWith('not-'))],
					enabled: true
				}))
			)
			.onConflictDoNothing();
		await testDb.db
			.insert(customFormats)
			.values({
				id: 'format-de-bluray',
				name: 'German Bluray',
				category: 'audio',
				conditions: [
					language('de'),
					{ name: 'bluray', type: 'source', source: 'bluray', required: true, negate: false }
				],
				enabled: true
			})
			.onConflictDoNothing();
		const base = { upgradesAllowed: true, minScore: 0, minScoreIncrement: 0 };
		const sources = {
			'resolution-2160p': 1000,
			'resolution-1080p': 500,
			'source-bluray': 400,
			'source-webdl': 300,
			'source-webrip': 300
		};
		await testDb.db
			.insert(scoringProfiles)
			.values([
				{
					...base,
					id: PROFILE,
					name: PROFILE,
					formatScores: { ...sources, 'format-de': 500, 'format-multi': 100, 'format-fr': -200 }
				},
				{ ...base, id: PLAIN, name: PLAIN, formatScores: sources },
				{
					...base,
					id: ACCEPTED,
					name: ACCEPTED,
					formatScores: { ...sources, 'format-de': 500 },
					acceptedFormatIds: ['format-de']
				},
				...Object.entries({
					[PENALTY]: { 'format-not-de': -10_000 },
					[BAN]: { 'format-not-de': BANNED_SCORE },
					[BIT]: { 'format-de': 200 },
					[COMBINED]: { 'format-de-bluray': 300 },
					[MIXED]: { 'format-de': 5000, 'format-fr': -6000 },
					[MIXED_BAN]: { 'format-de': 5000, 'format-fr': BANNED_SCORE }
				}).map(([id, scores]) => ({
					...base,
					minScore: -20_000,
					id,
					name: id,
					formatScores: { ...sources, ...scores }
				}))
			])
			.onConflictDoNothing();
		profileId = PROFILE;
		fileIds = [];
		await testDb.db.insert(rootFolders).values([
			{ id: 'rf-movies', name: 'Movies', path: join(dir, 'movies'), mediaType: 'movie' },
			{ id: 'rf-tv', name: 'TV', path: join(dir, 'tv'), mediaType: 'tv' }
		]);
		invalidateRootFolderPathCache();
		extractMediaInfo.mockReset();
		searchEnhanced.mockReset();
		grab.mockReset().mockResolvedValue(createGrabResponse());
	});

	async function onDisk(path: string) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, 'video');
	}

	async function seedMovie({ name = 'Test Movie (2026) WEBDL-1080p', ...file }: FileOptions = {}) {
		const relativePath = name.endsWith('.strm') ? name : `${name}.mkv`;
		await testDb.db.insert(movies).values({
			id: 'movie-1',
			tmdbId: 1,
			title: 'Test Movie',
			year: 2026,
			path: 'Test Movie (2026)',
			rootFolderId: 'rf-movies',
			scoringProfileId: profileId,
			monitored: true,
			hasFile: true
		});
		const id = randomUUID();
		fileIds.push(id);
		await testDb.db.insert(movieFiles).values({ id, movieId: 'movie-1', relativePath, ...file });
		await onDisk(join(dir, 'movies', 'Test Movie (2026)', relativePath));
	}

	async function seedEpisodes(files: FileOptions[] = [{}]) {
		await testDb.db.insert(series).values({
			id: 'series-1',
			tmdbId: 2,
			title: 'Test Show',
			path: 'Test Show (2026)',
			rootFolderId: 'rf-tv',
			scoringProfileId: profileId,
			monitored: true
		});
		await testDb.db
			.insert(seasons)
			.values({ id: 'season-1', seriesId: 'series-1', seasonNumber: 1, monitored: true });
		for (const [index, file] of files.entries()) {
			const number = index + 1;
			await testDb.db.insert(episodes).values({
				id: `episode-${number}`,
				seriesId: 'series-1',
				seasonId: 'season-1',
				seasonNumber: 1,
				episodeNumber: number,
				airDate: '2026-01-01',
				// Only the first one is searched for, the pack covers all.
				monitored: number === 1,
				hasFile: true
			});
			const { name = `Test Show - S01E0${number} - Title WEBDL-1080p`, ...rest } = file;
			const relativePath = `Season 01/${name.endsWith('.strm') ? name : `${name}.mkv`}`;
			const id = randomUUID();
			fileIds.push(id);
			await testDb.db.insert(episodeFiles).values({
				id,
				seriesId: 'series-1',
				seasonNumber: 1,
				episodeIds: [`episode-${number}`],
				relativePath,
				...rest
			});
			await onDisk(join(dir, 'tv', 'Test Show (2026)', relativePath));
		}
	}

	async function search(titles: string[], dryRun = false) {
		grab.mockClear();
		searchEnhanced.mockResolvedValue({
			releases: titles.map((title) => createSearchRelease({ title })),
			indexerResults: []
		});
		const result = await new MonitoringSearchService().searchForUpgrades({
			cutoffUnmetOnly: false,
			ignoreCooldown: true,
			dryRun
		});
		return {
			grabbed: grab.mock.calls.map(([request]) => request.release.title as string),
			detail: result.upgradeDetails?.[0]
		};
	}

	/** The decision that every grab goes through, whoever asked for it. */
	async function decide(target: GrabRequest['target'], title: string) {
		const existingFiles = await (
			new GrabService() as unknown as {
				getExistingFiles: (request: Pick<GrabRequest, 'target'>) => Promise<never[]>;
			}
		).getExistingFiles({ target });
		const context = makeGrabDecisionContext({
			target,
			existingFiles,
			profile: (await qualityFilter.getProfile(profileId))!
		});
		context.release.title = title;
		return (await new UpgradeStage().evaluate(context)).accepted;
	}

	const cases = [
		{
			type: 'movie' as const,
			seed: seedMovie,
			files: movieFiles,
			target: { type: 'movie' as const, movieId: 'movie-1' },
			release: (tags: string) => `Test.Movie.2026.${tags}.h264-GRP`,
			sceneName: 'Test.Movie.2026.1080p.WEB-DL.h264-OLD'
		},
		{
			type: 'episode' as const,
			seed: (file?: FileOptions) => seedEpisodes([file ?? {}]),
			files: episodeFiles,
			target: { type: 'episode' as const, seriesId: 'series-1', episodeId: 'episode-1' },
			release: (tags: string) => `Test.Show.S01E01.${tags}.h264-GRP`,
			sceneName: 'Test.Show.S01E01.1080p.WEB-DL.h264-OLD'
		}
	];

	describe.each(cases)('$type', ({ seed, files, target, release, sceneName }) => {
		const german = release('German.DL.1080p.WEB-DL');
		const betterSource = release('1080p.BluRay');

		it('is not replaced by a release that only names the language it has', async () => {
			extractMediaInfo.mockResolvedValue(probed('ger', 'eng'));
			await seed();
			expect((await search([german])).grabbed).toEqual([]);
			expect(extractMediaInfo).toHaveBeenCalledTimes(1);

			const [row] = await testDb.db.select().from(files);
			expect(row).toMatchObject({ size: 5, mediaInfo: { audioLanguages: ['ger', 'eng'] } });
			expect((await search([german, release('German.MULTi.1080p.WEB-DL')])).grabbed).toEqual([]);
			expect(await decide(target, german)).toBe(false);
			expect(extractMediaInfo).toHaveBeenCalledTimes(1);
		});

		it('is not replaced only because of a score that came with an app update', async () => {
			extractMediaInfo.mockResolvedValue(probed('eng'));
			profileId = ACCEPTED;
			await seed({ sceneName });
			expect((await search([german])).grabbed).toEqual([]);
			expect((await search([german], true)).detail?.wouldGrab).toBe(false);
			expect(await decide(target, german)).toBe(false);
			// The very same scores, had the admin set them by hand.
			await testDb.db
				.update(scoringProfiles)
				.set({ acceptedFormatIds: [] })
				.where(eq(scoringProfiles.id, ACCEPTED));
			qualityFilter.clearProfileCache(ACCEPTED);
			expect(await decide(target, german)).toBe(true);
		});

		it('is still replaced by a release that also wins without the new score', async () => {
			extractMediaInfo.mockResolvedValue(probed('eng'));
			profileId = ACCEPTED;
			qualityFilter.clearProfileCache(ACCEPTED);
			await seed({ sceneName });
			expect((await search([betterSource])).grabbed).toEqual([betterSource]);
		});

		it('is judged the same by a dry run, which reports the probed score', async () => {
			extractMediaInfo.mockResolvedValue(probed('ger', 'eng'));
			await seed();
			const { grabbed, detail } = await search([german], true);
			expect(grabbed).toEqual([]);
			expect(detail).toMatchObject({
				wouldGrab: false,
				// 500 and 300 for the quality, 500 for German, 100 for more than one language
				existingFile: { score: 1400 },
				bestCandidate: { score: 1300, improvement: -100 }
			});
			expect((await testDb.db.select().from(files))[0].mediaInfo).not.toBeNull();
			expect((await search([german], true)).detail).toMatchObject({ wouldGrab: false });
			expect(extractMediaInfo).toHaveBeenCalledTimes(1);
		});

		it('is replaced when it does not have the language', async () => {
			extractMediaInfo.mockResolvedValue(probed('eng'));
			await seed();
			expect((await search([german], true)).detail).toMatchObject({ wouldGrab: true });
			expect((await search([german])).grabbed).toEqual([german]);
			expect(await decide(target, german)).toBe(true);
		});

		it.each([
			['cannot be probed', null],
			['has an untagged track', probed('eng', undefined)],
			['has a track of undetermined language', probed('und')]
		])(
			'is kept unless the release has the language and is better when it %s',
			async (_label, mediaInfo) => {
				extractMediaInfo.mockResolvedValue(mediaInfo);
				await seed();
				expect((await search([german])).grabbed).toEqual([]);
				expect((await search([german], true)).detail).toMatchObject({
					wouldGrab: false,
					reason: expect.stringContaining('Languages of the file unknown')
				});
				expect(await decide(target, german)).toBe(false);

				// It may have German, so a release without it is no upgrade, however good.
				const silent = release('2160p.WEB-DL');
				expect((await search([silent, betterSource])).grabbed).toEqual([]);
				expect((await search([silent], true)).detail).toMatchObject({
					wouldGrab: false,
					reason:
						'Languages of the file unknown: not replaced by a release without German, more than one language'
				});
				expect(await decide(target, silent)).toBe(false);

				const better = release('German.2160p.WEB-DL');
				expect((await search([better])).grabbed).toEqual([better]);
				expect(await decide(target, better)).toBe(true);
				// Also a failed probe is not repeated for every search.
				expect(extractMediaInfo).toHaveBeenCalledTimes(1);
			}
		);

		it('counts a language of the file against a better source without it', async () => {
			extractMediaInfo.mockResolvedValue(probed('ger'));
			await seed();
			expect((await search([betterSource])).grabbed).toEqual([]);
		});

		it('does not score lower for what the probe finds', async () => {
			// Else silent releases with a French track would replace each other forever.
			extractMediaInfo.mockResolvedValue(probed('fre'));
			await seed({ sceneName });
			expect((await search([release('1080p.WEB-DL')])).grabbed).toEqual([]);
			expect(extractMediaInfo).not.toHaveBeenCalled();
			await testDb.db.update(files).set({ mediaInfo: probed('fre') });
			expect((await search([release('1080p.WEB-DL')])).grabbed).toEqual([]);
			expect(await decide(target, release('1080p.WEB-DL'))).toBe(false);
		});

		it('believes the release title of a file that names a language', async () => {
			extractMediaInfo.mockResolvedValue(null);
			await seed({ sceneName: sceneName.replace('1080p', 'English.1080p') });
			expect((await search([german])).grabbed).toEqual([german]);
		});

		it('is not probed for a release that would not win anyway', async () => {
			await seed();
			expect((await search([release('1080p.WEB-DL'), release('1080p.HDTV')])).grabbed).toEqual([]);
			expect(extractMediaInfo).not.toHaveBeenCalled();
		});

		it('is not probed when the profile scores no languages', async () => {
			profileId = PLAIN;
			await seed();
			expect((await search([german, betterSource])).grabbed).toEqual([betterSource]);
			expect(await decide(target, betterSource)).toBe(true);
			expect(extractMediaInfo).not.toHaveBeenCalled();
		});

		it('is not probed when its name does not show its quality', async () => {
			await seed({ name: 'Test' });
			expect((await search([german])).grabbed).toEqual([]);
			expect(extractMediaInfo).not.toHaveBeenCalled();
		});

		it.each([
			['a .strm file', { name: 'Test WEBDL-1080p.strm' }],
			['a placeholder', { isPlaceholder: true }]
		])('leaves %s alone', async (_label, file) => {
			await seed(file);
			expect((await search([german])).grabbed).toEqual([german]);
			expect(await decide(target, german)).toBe(true);
			expect(extractMediaInfo).not.toHaveBeenCalled();
			expect((await testDb.db.select().from(files))[0].mediaInfo).toBeNull();
		});
	});

	describe.each(cases)(
		'$type file whose name does not show its quality',
		({ seed, files, target, release }) => {
			const silent = release('2160p.WEB-DL');
			const german = release('German.2160p.WEB-DL');
			const LOST = 'Higher resolution does not outweigh the loss of German';
			const UNKNOWN =
				'Languages of the file unknown: not replaced by a release without German, more than one language';

			it.each([
				['has the language', probed('ger'), silent, LOST],
				['has unknown languages', null, silent, UNKNOWN],
				['has unknown languages', null, german, null],
				['lacks the language', probed('eng'), silent, null]
			])('%s: %#', async (_label, mediaInfo, title, refusal) => {
				extractMediaInfo.mockResolvedValue(mediaInfo);
				await seed({ name: 'Test' });
				await testDb.db.update(files).set({ quality: { resolution: '1080p' } });
				expect(await decide(target, title)).toBe(refusal === null);
				expect((await search([title])).grabbed).toEqual(refusal === null ? [title] : []);
				expect((await search([title], true)).detail).toMatchObject({
					wouldGrab: refusal === null,
					reason: refusal ?? expect.any(String)
				});
				if (refusal) {
					const context = { profile: await qualityFilter.getProfile(profileId) };
					const Specification =
						target.type === 'movie'
							? MovieUpgradeableSpecification
							: EpisodeUpgradeableSpecification;
					const [existingFile] = await testDb.db.select().from(files);
					const result = await new Specification().isSatisfied(
						{ ...context, existingFile } as never,
						{ title, score: 0 }
					);
					expect(result.reason).toBe(refusal);
				}
			});
		}
	);

	describe('season pack', () => {
		const pack = 'Test.Show.S01.German.DL.1080p.WEB-DL.h264-GRP';
		const target = {
			type: 'season' as const,
			seriesId: 'series-1',
			seasonNumber: 1,
			episodeIds: ['episode-1', 'episode-2', 'episode-3']
		};

		it.each([
			['is turned away when most files have the language', ['ger', 'ger', 'eng'], false],
			['is taken when most files lack it', ['eng', 'eng', 'ger'], true]
		])('%s', async (_label, languages, accepted) => {
			await seedEpisodes([{}, {}, {}]);
			extractMediaInfo.mockImplementation(async (path: string) =>
				probed(languages[Number(/E0(\d)/.exec(path)![1]) - 1])
			);
			expect(await decide(target, pack)).toBe(accepted);
			expect(await decide(target, pack)).toBe(accepted);
			expect(extractMediaInfo).toHaveBeenCalledTimes(3);
			const rows = await testDb.db.select().from(episodeFiles);
			expect(rows.map((row) => row.mediaInfo?.audioLanguages?.[0])).toEqual(languages);
		});

		it('is turned away when it only wins by a score that came with an app update', async () => {
			extractMediaInfo.mockResolvedValue(probed('eng'));
			profileId = ACCEPTED;
			qualityFilter.clearProfileCache(ACCEPTED);
			await seedEpisodes([{}, {}, {}]);
			expect(await decide(target, pack)).toBe(false);
			expect(await decide(target, 'Test.Show.S01.1080p.BluRay.h264-GRP')).toBe(true);
			// The very same scores, had the admin set them by hand.
			await testDb.db
				.update(scoringProfiles)
				.set({ acceptedFormatIds: [] })
				.where(eq(scoringProfiles.id, ACCEPTED));
			qualityFilter.clearProfileCache(ACCEPTED);
			expect(await decide(target, pack)).toBe(true);
		});
	});

	describe('every kind of file against every kind of release', () => {
		const QUALITY = { higher: '2160p.BluRay', equal: '1080p.WEB-DL', lower: '720p.WEB-DL' };
		const files = {
			'has German': probed('ger'),
			'has English': probed('eng'),
			'has German and French': probed('ger', 'fre'),
			'has German and an untagged track': probed('ger', undefined),
			'has English and an untagged track': probed('eng', undefined),
			'has an undetermined track': probed('und'),
			'cannot be probed': null
		};
		const unknown = [
			'has German and an untagged track',
			'has English and an untagged track',
			'has an undetermined track',
			'cannot be probed'
		];

		// Per file: which qualities replace it when the release names German, and when it does not.
		const wantsGerman = (silent: string) => ({
			'has German': ['higher', ''],
			'has English': ['higher equal lower', silent],
			'has German and French': ['higher', ''],
			unknown: ['higher', '']
		});
		const expected: Record<string, Record<string, string[]>> = {
			[PENALTY]: wantsGerman('higher'),
			// A release that does not name German is banned.
			[BAN]: wantsGerman(''),
			[MIXED]: wantsGerman('higher'),
			[MIXED_BAN]: wantsGerman('higher'),
			// Quality counts for more than the language, also for a file that has it.
			[BIT]: {
				'has German': ['higher', 'higher'],
				'has English': ['higher equal', 'higher'],
				'has German and French': ['higher', 'higher'],
				unknown: ['higher', 'higher']
			}
		};
		// Nothing but the quality counts, or the format does not fit a WEB-DL in any language.
		for (const profile of [PLAIN, COMBINED]) {
			expected[profile] = Object.fromEntries(
				[...Object.keys(wantsGerman('')), 'unknown'].map((name) => [name, ['higher', 'higher']])
			);
		}
		for (const rows of Object.values(expected)) {
			for (const name of unknown) rows[name] = rows.unknown;
			delete rows.unknown;
		}

		it.each(
			Object.entries(expected).flatMap(([profile, rows]) =>
				Object.entries(rows).map(([name, row]) => ({ profile, name, row }))
			)
		)('$profile: a file that $name', async ({ profile: id, name, row }) => {
			extractMediaInfo.mockResolvedValue(null);
			const { compareWithLibraryFile } = await import('./compare-library-file.js');
			const profile = (await qualityFilter.getProfile(id))!;
			const taken = async (tags: string) => {
				const qualities: string[] = [];
				for (const [quality, name_] of Object.entries(QUALITY)) {
					const file = {
						id: randomUUID(),
						relativePath: 'Test Movie (2026) WEBDL-1080p.mkv',
						mediaInfo: files[name as keyof typeof files]
					};
					const release = `Test.Movie.2026.${tags}${name_}.h264-GRP`;
					const result = await compareWithLibraryFile('movie', file, release, profile, {});
					expect(Number.isFinite(result.improvement)).toBe(true);
					if (result.isUpgrade) qualities.push(quality);
				}
				return qualities.join(' ');
			};
			expect([await taken('German.'), await taken('')]).toEqual(row);
			// Naming a language that is not wanted never gains anything.
			for (const quality of (await taken('French.')).split(' ')) expect(row[1]).toContain(quality);
		});
	});

	describe('one search run', () => {
		const item = cases[0];
		const german = item.release('German.DL.1080p.WEB-DL');

		it('stops probing when its time is used up, and the next run goes on', async () => {
			await item.seed();
			await seedEpisodes();
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				extractMediaInfo.mockImplementation(async () => {
					vi.setSystemTime(Date.now() + 31 * 60 * 1000);
					return probed('ger');
				});
				searchEnhanced.mockImplementation(async (criteria: { searchType: string }) => ({
					releases: [
						// Not even a better one without German: the file may have it.
						createSearchRelease({
							title: (criteria.searchType === 'movie' ? item : cases[1]).release('2160p.WEB-DL')
						}),
						createSearchRelease({
							title:
								criteria.searchType === 'movie'
									? german
									: cases[1].release('German.DL.1080p.WEB-DL')
						})
					],
					indexerResults: []
				}));
				const run = () =>
					new MonitoringSearchService().searchForUpgrades({
						cutoffUnmetOnly: false,
						ignoreCooldown: true
					});
				await run();
				expect(extractMediaInfo).toHaveBeenCalledTimes(1);
				await run();
				expect(extractMediaInfo).toHaveBeenCalledTimes(2);
				// A file that was not probed in time counts as one with unknown languages.
				expect(grab).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		it('waits only once for a file that does not get its turn', async () => {
			await item.seed();
			extractMediaInfo.mockImplementation(
				async (_path: string, { onWaitedOut }: { onWaitedOut: () => void }) => {
					onWaitedOut();
					return null;
				}
			);
			const releases = [german, item.release('2160p.WEB-DL'), item.release('1080p.BluRay')];
			expect((await search(releases)).grabbed).toEqual([]);
			expect(extractMediaInfo).toHaveBeenCalledTimes(1);
			// The next run tries it again.
			extractMediaInfo.mockReset().mockResolvedValue(probed('eng'));
			expect((await search(releases)).grabbed).toEqual([german]);
			expect(extractMediaInfo).toHaveBeenCalledTimes(1);
		});

		it('passes its cancellation on to the probe', async () => {
			await item.seed();
			const controller = new AbortController();
			extractMediaInfo.mockImplementation(
				(_path: string, { signal }: { signal: AbortSignal }) =>
					new Promise((resolve) => {
						signal.addEventListener('abort', () => resolve(null));
						controller.abort();
					})
			);
			searchEnhanced.mockResolvedValue({
				releases: [german, item.release('2160p.WEB-DL')].map((title) =>
					createSearchRelease({ title })
				),
				indexerResults: []
			});
			await expect(
				new MonitoringSearchService().searchForUpgrades({
					cutoffUnmetOnly: false,
					ignoreCooldown: true,
					signal: controller.signal
				})
			).rejects.toThrow('cancelled');
			expect(extractMediaInfo).toHaveBeenCalledTimes(1);
			expect(grab).not.toHaveBeenCalled();
		});
	});

	it('uses the summary of a file that was probed before the inventory existed', async () => {
		await seedMovie();
		const target = { type: 'movie' as const, movieId: 'movie-1' };
		const german = 'Test.Movie.2026.German.DL.1080p.WEB-DL.h264-GRP';
		const set = (audioLanguages: string[]) =>
			testDb.db
				.update(movieFiles)
				.set({ mediaInfo: { audioLanguages } })
				.where(eq(movieFiles.id, fileIds[0]));
		await set(['de']);
		expect(await decide(target, german)).toBe(false);
		await set(['en']);
		expect(await decide(target, german)).toBe(true);
		expect(extractMediaInfo).not.toHaveBeenCalled();
	});
});
