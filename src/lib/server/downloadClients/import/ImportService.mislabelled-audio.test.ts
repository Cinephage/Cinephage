/**
 * A release whose title promises a wanted audio language that the probe of the
 * imported files disproves is imported, but blocklisted for automatic grabs.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodes,
	indexers,
	languageProfiles,
	languageSettings,
	movies,
	rootFolders,
	seasons,
	series
} from '#lib/server/db/schema.js';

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

vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: { markImported: vi.fn(), markFailed: vi.fn() }
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/media-info.js')>();
	return {
		...actual,
		mediaInfoService: { extractMediaInfo: (...args: unknown[]) => extractMediaInfo(...args) }
	};
});

const { ImportService } = await import('./ImportService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');

const CLIENT_ID = 'dc-mislabelled';
const DAY_MS = 24 * 60 * 60 * 1000;

type QueueItem = typeof downloadQueue.$inferSelect;
interface ImportOutcome {
	success: boolean;
	importedFiles: Array<{ destPath?: string }>;
}

/** Media info as the probe stores it for a local file. */
function probed(...languages: Array<string | undefined>) {
	return {
		videoCodec: 'hevc',
		width: 1920,
		height: 1080,
		audioLanguages: languages.filter((language) => language !== undefined),
		streams: {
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
		}
	};
}

describe('ImportService and releases with a false audio claim', () => {
	let rootDir: string;
	let downloadDir: string;

	// Not touched by clearTestDb, and no test changes them.
	beforeAll(async () => {
		await testDb.db.insert(indexers).values({
			id: 'indexer-1',
			name: 'Indexer',
			definitionId: 'newznab',
			baseUrl: 'http://indexer.example'
		});
		await testDb.db.insert(languageProfiles).values({
			id: 'profile-de',
			name: 'German',
			audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
			subtitles: [{ tag: 'de', variant: 'regular', accessibility: 'any' }],
			cutoffRank: null,
			minimumScore: 70,
			upgradesAllowed: true
		});
		await testDb.db
			.insert(languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'profile-de' })
			.onConflictDoUpdate({
				target: languageSettings.id,
				set: { defaultProfileId: 'profile-de' }
			});
		await testDb.db.insert(languageProfiles).values({
			id: 'profile-no-list',
			name: 'Original only',
			audio: { preferOriginal: true, languages: [], mode: 'prefer' },
			subtitles: [],
			cutoffRank: null,
			minimumScore: 70,
			upgradesAllowed: true
		});
	});

	beforeEach(async () => {
		clearTestDb(testDb);
		await testDb.db.delete(downloadHistory);
		extractMediaInfo.mockReset();
		rootDir = await mkdtemp(join(tmpdir(), 'cinephage-mislabelled-root-'));
		downloadDir = await mkdtemp(join(tmpdir(), 'cinephage-mislabelled-dl-'));
		await testDb.db.insert(rootFolders).values([
			{ id: 'rf-movies', name: 'Movies', path: join(rootDir, 'movies'), mediaType: 'movie' },
			{ id: 'rf-tv', name: 'TV', path: join(rootDir, 'tv'), mediaType: 'tv' }
		]);
		await testDb.db.insert(downloadClients).values({
			id: CLIENT_ID,
			name: 'client',
			implementation: 'sabnzbd',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		ImportService.resetInstance();
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
		await rm(downloadDir, { recursive: true, force: true });
	});

	async function addVideo(name: string) {
		const path = join(downloadDir, name);
		await writeFile(path, Buffer.alloc(1, 1));
		await truncate(path, 60 * 1024 * 1024);
	}

	async function runImport(
		method: 'importMovie' | 'importSeries',
		overrides: Partial<typeof downloadQueue.$inferInsert>
	) {
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: CLIENT_ID,
			downloadId: 'dl-1',
			indexerId: 'indexer-1',
			protocol: 'usenet',
			status: 'completed',
			isAutomatic: true,
			outputPath: downloadDir,
			...overrides
		} as typeof downloadQueue.$inferInsert);
		const [queueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, id));
		const worker = new ImportWorker({ queueItemId: id, mediaType: 'movie', title: 'Test' });
		const service = ImportService.getInstance() as unknown as Record<
			typeof method,
			(
				queueItem: QueueItem,
				worker: InstanceType<typeof ImportWorker>,
				importOptions: Record<string, unknown>,
				canMoveFiles: boolean
			) => Promise<ImportOutcome>
		>;
		const result = await service[method](queueItem, worker, {}, false);
		const [history] = await testDb.db.select().from(downloadHistory);
		const entries = await testDb.db.select().from(blocklist);
		return { result, history, entries };
	}

	async function importMovie(overrides: Partial<typeof downloadQueue.$inferInsert> = {}) {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 42,
			title: 'Test Movie',
			year: 2026,
			path: 'Test Movie (2026)',
			rootFolderId: 'rf-movies'
		});
		await addVideo('Test.Movie.2026.mkv');
		const outcome = await runImport('importMovie', {
			title: 'Test.Movie.2026.German.DL.1080p.WEB.h264-GRP',
			movieId,
			...overrides
		});
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		return { ...outcome, movie };
	}

	async function importPack(
		audioByEpisode: Array<Array<string | undefined> | 'unreadable'>,
		overrides: Partial<typeof downloadQueue.$inferInsert> = {},
		episodeTitle = 'Episode'
	) {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 43,
			title: 'Test Show',
			year: 2026,
			path: 'Test Show (2026)',
			rootFolderId: 'rf-tv',
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const rows = await testDb.db
			.insert(episodes)
			.values(
				audioByEpisode.map((_, index) => ({
					seriesId,
					seasonNumber: 1,
					episodeNumber: index + 1,
					title: episodeTitle
				}))
			)
			.returning();
		for (const index of audioByEpisode.keys()) await addVideo(`Test.Show.S01E0${index + 1}.mkv`);
		extractMediaInfo.mockImplementation(async (path: string) => {
			const audio = audioByEpisode[Number(/S01E0(\d)/.exec(path)![1]) - 1];
			return audio === 'unreadable' ? null : probed(...audio);
		});
		const outcome = await runImport('importSeries', {
			title: 'Test.Show.S01.German.DL.1080p.WEB.h264-GRP',
			seriesId,
			seasonNumber: 1,
			episodeIds: rows.map((row) => row.id),
			...overrides
		});
		return { ...outcome, seriesId, episodeIds: rows.map((row) => row.id) };
	}

	it('imports the movie, blocklists the release for 30 days and says why in the history', async () => {
		extractMediaInfo.mockResolvedValue(probed('eng'));

		const { result, history, entries, movie } = await importMovie();

		expect(result.success).toBe(true);
		await expect(access(result.importedFiles[0].destPath!)).resolves.toBeUndefined();
		expect(movie.hasFile).toBe(true);
		expect(movie.languageShortfall).toBe(true);

		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			title: 'Test.Movie.2026.German.DL.1080p.WEB.h264-GRP',
			sourceTitle: 'Test.Movie.2026.German.DL.1080p.WEB.h264-GRP',
			reason: 'bad_release',
			movieId: movie.id,
			indexerId: 'indexer-1',
			protocol: 'usenet'
		});
		const days = (new Date(entries[0].expiresAt!).getTime() - Date.now()) / DAY_MS;
		expect(days).toBeGreaterThan(29);
		expect(days).toBeLessThanOrEqual(30);

		expect(history.status).toBe('imported');
		expect(history.statusReason).toBe(
			'Release title claims German audio, but the imported audio is English' +
				' - automatic searches will skip this release'
		);
		expect(entries[0].message).toBe(history.statusReason);
	});

	it('does not blocklist an original-language claim when no language list is set', async () => {
		await testDb.db
			.update(languageSettings)
			.set({ defaultProfileId: 'profile-no-list' })
			.where(eq(languageSettings.id, 'singleton'));
		try {
			extractMediaInfo.mockResolvedValue(probed('eng'));
			const movieId = randomUUID();
			await testDb.db.insert(movies).values({
				id: movieId,
				tmdbId: 44,
				title: 'Japanese Film',
				year: 2026,
				path: 'Japanese Film (2026)',
				rootFolderId: 'rf-movies',
				originalLanguage: 'ja'
			});
			await addVideo('Japanese.Film.2026.mkv');
			const { result, history, entries } = await runImport('importMovie', {
				title: 'Japanese.Film.2026.Japanese.1080p.WEB.h264-GRP',
				movieId
			});

			expect(result.success).toBe(true);
			expect(entries).toHaveLength(0);
			expect(history.statusReason).toBeNull();
		} finally {
			await testDb.db
				.update(languageSettings)
				.set({ defaultProfileId: 'profile-de' })
				.where(eq(languageSettings.id, 'singleton'));
		}
	});

	it.each([
		['German', 'eng', 1],
		['English', 'ger', 0]
	])(
		'with "German, English" and a release that claims %s and brings %s',
		async (claimed, audio, count) => {
			const profile = eq(languageProfiles.id, 'profile-de');
			const setLanguages = (languages: string[]) =>
				testDb.db
					.update(languageProfiles)
					.set({ audio: { preferOriginal: false, languages, mode: 'prefer' } })
					.where(profile);
			await setLanguages(['de', 'en']);
			try {
				extractMediaInfo.mockResolvedValue(probed(audio));
				const { result, history, entries, movie } = await importMovie({
					title: `Test.Movie.2026.${claimed}.1080p.WEB.h264-GRP`
				});

				expect(result.success).toBe(true);
				// The file has a listed language, so the movie shows no audio gap.
				expect(movie.languageShortfall).toBe(false);
				expect(entries).toHaveLength(count);
				if (count > 0) {
					expect(entries[0].reason).toBe('bad_release');
					expect(entries[0].message).toBe(history.statusReason);
				} else {
					expect(history.statusReason).toBeNull();
				}
			} finally {
				await setLanguages(['de']);
			}
		}
	);

	it('reports a manual grab in the history without blocklisting it', async () => {
		extractMediaInfo.mockResolvedValue(probed('eng'));

		const { history, entries } = await importMovie({ isAutomatic: false });

		expect(entries).toHaveLength(0);
		expect(history.statusReason).toBe(
			'Release title claims German audio, but the imported audio is English'
		);
	});

	it.each([
		['the audio is as promised', ['ger', 'eng'], undefined],
		['a track has no language tag', ['eng', undefined], undefined],
		['the title only says multi', ['eng'], 'Test.Movie.2026.MULTi.1080p.WEB.h264-GRP']
	])('leaves a movie release alone when %s', async (_label, audio, title) => {
		extractMediaInfo.mockResolvedValue(probed(...audio));

		const { result, history, entries } = await importMovie(title ? { title } : {});

		expect(result.success).toBe(true);
		expect(entries).toHaveLength(0);
		expect(history.statusReason).toBeNull();
	});

	it('keeps the reason when the import recovers a failed history row', async () => {
		extractMediaInfo.mockResolvedValue(probed('eng'));
		const addedAt = '2026-01-01T00:00:00.000Z';
		await testDb.db.insert(downloadHistory).values({
			downloadId: 'dl-1',
			title: 'Test.Movie.2026.German.DL.1080p.WEB.h264-GRP',
			status: 'failed',
			statusReason: 'Failed to transfer file',
			grabbedAt: addedAt
		});

		const { history } = await importMovie({ addedAt });

		expect(history.status).toBe('imported');
		expect(history.statusReason).toContain('claims German audio');
	});

	it('blocklists a season pack when every file disproves the claim', async () => {
		const { result, history, entries, seriesId, episodeIds } = await importPack([
			['eng'],
			['eng', 'fre']
		]);

		expect(result.importedFiles).toHaveLength(2);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ reason: 'bad_release', seriesId, episodeIds });
		expect(history.statusReason).toContain('claims German audio');
	});

	it.each([
		['has the language', ['ger', 'eng']],
		['has an untagged track', ['eng', undefined]],
		['has a track in several languages', ['mul']]
	])('keeps a season pack available when one of its files %s', async (_label, audio) => {
		const { result, history, entries } = await importPack([['eng'], audio]);

		expect(result.importedFiles).toHaveLength(2);
		expect(entries).toHaveLength(0);
		expect(history.statusReason).toBeNull();
	});

	it('reports only the partial import when a file of a season pack failed', async () => {
		const { result, history, entries } = await importPack([['eng'], 'unreadable']);

		expect(result.importedFiles).toHaveLength(1);
		expect(entries).toHaveLength(0);
		expect(history.statusReason).toBe('Imported 1 of 2 video files; 1 could not be imported');
	});

	it('does not take a word of the episode title for a claim', async () => {
		const { entries } = await importPack(
			[['eng']],
			{ title: 'Test.Show.S01E01.The.German.Guest.1080p.WEB.h264-GRP' },
			'The German Guest'
		);

		expect(entries).toHaveLength(0);
	});
});
