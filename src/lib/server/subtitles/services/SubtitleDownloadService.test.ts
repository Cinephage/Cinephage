import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import { resolve } from 'node:path';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	rootFolders,
	series,
	subtitleHistory,
	subtitleProviders,
	subtitleSearchState,
	subtitles
} from '#lib/server/db/schema.js';
import type { SubtitleSearchResult } from '../types';
import AdmZip from 'adm-zip';

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		writeFile: vi.fn(actual.writeFile),
		rename: vi.fn(actual.rename)
	};
});

const providerDownloadMock = vi.hoisted(() => vi.fn());
const getProviderInstanceMock = vi.hoisted(() => vi.fn());
const acquireRateLimitMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const recordErrorMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const syncSubtitleMock = vi.hoisted(() => vi.fn());
const notifierQueueUpdateMock = vi.hoisted(() => vi.fn());
const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	error: vi.fn(),
	warn: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis()
}));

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

vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger)
}));

vi.mock('#lib/server/notifications/mediabrowser/index.js', () => ({
	getMediaBrowserNotifier: () => ({ queueUpdate: notifierQueueUpdateMock })
}));

vi.mock('./SubtitleProviderManager', () => ({
	getSubtitleProviderManager: () => ({
		getProviderInstance: getProviderInstanceMock,
		acquireRateLimit: acquireRateLimitMock,
		recordError: recordErrorMock
	})
}));

const extractEmbeddedMock = vi.hoisted(() => vi.fn());
vi.mock('../embedded/extract.js', () => ({
	extractEmbeddedSubtitle: extractEmbeddedMock
}));

vi.mock('./SubtitleSyncService', () => ({
	getSubtitleSyncService: () => ({
		syncSubtitle: syncSubtitleMock
	})
}));

const { SubtitleDownloadService } = await import('./SubtitleDownloadService');
const { CandidateRefusedError } = await import('../acquisition.js');
const mockedWriteFile = fsPromises.writeFile as unknown as ReturnType<typeof vi.fn>;
const mockedRename = fsPromises.rename as unknown as ReturnType<typeof vi.fn>;

const SRT_CONTENT = '1\n00:00:00,000 --> 00:00:01,000\nHello\n';

function buildZip(entries: Record<string, string>): Buffer {
	const zip = new AdmZip();
	for (const [name, content] of Object.entries(entries)) {
		zip.addFile(name, Buffer.from(content, 'utf-8'));
	}
	return zip.toBuffer();
}

const ROOT_PATH = '/tmp/cinephage-subtitle-download-service';

function buildSearchResult(overrides: Partial<SubtitleSearchResult> = {}): SubtitleSearchResult {
	return {
		providerId: 'provider-1',
		providerName: 'Test Provider',
		providerSubtitleId: 'sub-1',
		language: 'en',
		title: 'Test Subtitle',
		isForced: false,
		isHearingImpaired: false,
		format: 'srt',
		isHashMatch: false,
		matchScore: 87,
		...overrides
	};
}

async function seedMovie(): Promise<string> {
	const rootFolderId = 'root-movie';
	const movieId = 'movie-1';
	const providerId = 'provider-1';

	await testDb.db.insert(subtitleProviders).values({
		id: providerId,
		name: 'Test Provider',
		implementation: 'opensubtitles',
		enabled: true,
		priority: 1,
		requestsPerMinute: 60
	});

	await testDb.db.insert(rootFolders).values({
		id: rootFolderId,
		name: 'Movies',
		path: ROOT_PATH,
		mediaType: 'movie'
	});

	await testDb.db.insert(movies).values({
		id: movieId,
		tmdbId: 101,
		title: 'Test Movie',
		path: 'Test Movie (2024)',
		rootFolderId
	});

	await testDb.db.insert(movieFiles).values({
		id: 'movie-file-1',
		movieId,
		relativePath: 'Test.Movie.2024.mkv'
	});

	return movieId;
}

/** Three episodes of one season, each with its own file. */
async function seedSeason(): Promise<string[]> {
	await testDb.db.insert(subtitleProviders).values({
		id: 'provider-1',
		name: 'Test Provider',
		implementation: 'subdl',
		enabled: true,
		priority: 1,
		requestsPerMinute: 60
	});
	await testDb.db.insert(rootFolders).values({
		id: 'root-tv',
		name: 'TV',
		path: ROOT_PATH,
		mediaType: 'tv'
	});
	await testDb.db.insert(series).values({
		id: 'series-1',
		tmdbId: 1,
		title: 'Show',
		path: 'Show (2020)',
		rootFolderId: 'root-tv'
	});
	const ids: string[] = [];
	for (const episodeNumber of [1, 2, 3]) {
		const id = `episode-${episodeNumber}`;
		await testDb.db.insert(episodes).values({
			id,
			seriesId: 'series-1',
			seasonNumber: 1,
			episodeNumber,
			title: `Episode ${episodeNumber}`
		});
		await testDb.db.insert(episodeFiles).values({
			id: `file-${episodeNumber}`,
			seriesId: 'series-1',
			seasonNumber: 1,
			episodeIds: [id],
			relativePath: `Season 01/Show.S01E0${episodeNumber}.mkv`
		});
		ids.push(id);
	}
	await fsPromises.mkdir(`${ROOT_PATH}/Show (2020)/Season 01`, { recursive: true });
	return ids;
}

async function seedMultiFileMovie(): Promise<{
	movieId: string;
	file2160pId: string;
	file1080pId: string;
}> {
	const rootFolderId = 'root-movie';
	const movieId = 'movie-1';
	const providerId = 'provider-1';

	await testDb.db.insert(subtitleProviders).values({
		id: providerId,
		name: 'Test Provider',
		implementation: 'opensubtitles',
		enabled: true,
		priority: 1,
		requestsPerMinute: 60
	});

	await testDb.db.insert(rootFolders).values({
		id: rootFolderId,
		name: 'Movies',
		path: ROOT_PATH,
		mediaType: 'movie'
	});

	await testDb.db.insert(movies).values({
		id: movieId,
		tmdbId: 101,
		title: 'Test Movie',
		path: 'Test Movie (2024)',
		rootFolderId
	});

	await testDb.db.insert(movieFiles).values({
		id: 'movie-file-2160p',
		movieId,
		relativePath: 'Test.Movie.2024.2160p.mkv'
	});

	await testDb.db.insert(movieFiles).values({
		id: 'movie-file-1080p',
		movieId,
		relativePath: 'Test.Movie.2024.1080p.mkv'
	});

	return { movieId, file2160pId: 'movie-file-2160p', file1080pId: 'movie-file-1080p' };
}

describe('SubtitleDownloadService', () => {
	beforeEach(async () => {
		testDb.db.delete(subtitleHistory).run();
		testDb.db.delete(subtitles).run();
		testDb.db.delete(movieFiles).run();
		testDb.db.delete(movies).run();
		testDb.db.delete(episodeFiles).run();
		testDb.db.delete(episodes).run();
		testDb.db.delete(series).run();
		testDb.db.delete(rootFolders).run();
		testDb.db.delete(subtitleProviders).run();

		await fsPromises.rm(ROOT_PATH, { recursive: true, force: true });
		providerDownloadMock.mockReset();
		getProviderInstanceMock.mockReset();
		acquireRateLimitMock.mockReset().mockResolvedValue(undefined);
		recordErrorMock.mockReset().mockResolvedValue(undefined);
		syncSubtitleMock.mockReset();
		notifierQueueUpdateMock.mockReset();
		extractEmbeddedMock.mockReset();
		mockedWriteFile.mockClear();
		mockedRename.mockClear();
		mockLogger.info.mockClear();
		mockLogger.error.mockClear();
		mockLogger.warn.mockClear();
		mockLogger.debug.mockClear();

		providerDownloadMock.mockResolvedValue(Buffer.from(SRT_CONTENT, 'utf-8'));
		getProviderInstanceMock.mockResolvedValue({
			download: providerDownloadMock
		});
		syncSubtitleMock.mockResolvedValue({
			success: true,
			offsetMs: 1250
		});
	});

	afterAll(async () => {
		await fsPromises.rm(ROOT_PATH, { recursive: true, force: true });
		// The symlink-escape test writes a sibling directory outside the root.
		await fsPromises.rm(`${ROOT_PATH}-outside`, { recursive: true, force: true });
		destroyTestDb(testDb);
	});

	it('automatically syncs downloaded subtitles', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		const result = await service.downloadForMovie(movieId, buildSearchResult());

		expect(syncSubtitleMock).toHaveBeenCalledTimes(1);
		expect(syncSubtitleMock).toHaveBeenCalledWith(result.subtitleId);
		expect(result.wasSynced).toBe(true);
		expect(result.syncOffset).toBe(1250);

		const savedSubtitles = await testDb.db.select().from(subtitles);
		expect(savedSubtitles).toHaveLength(1);
		expect(savedSubtitles[0].id).toBe(result.subtitleId);

		const historyRows = await testDb.db.select().from(subtitleHistory);
		expect(historyRows).toHaveLength(1);
		expect(historyRows[0].action).toBe('downloaded');
	});

	it('skips automatic sync for forced subtitles', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		await service.downloadForMovie(movieId, buildSearchResult({ isForced: true }));

		expect(syncSubtitleMock).not.toHaveBeenCalled();
	});

	it('does not fail the download when automatic sync fails', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		syncSubtitleMock.mockResolvedValueOnce({
			success: false,
			offsetMs: 0,
			error: 'alass sync failed'
		});

		const result = await service.downloadForMovie(movieId, buildSearchResult());

		expect(result.subtitleId).toBeTruthy();
		expect(result.path).toContain('Test.Movie.2024.en.srt');
		expect(result.wasSynced).toBe(false);
		expect(result.syncOffset).toBeNull();
		expect(syncSubtitleMock).toHaveBeenCalledTimes(1);
		expect(mockLogger.warn).toHaveBeenCalledWith(
			{ subtitleId: result.subtitleId, error: 'alass sync failed' },
			'Automatic subtitle sync failed after download'
		);
	});

	it('links a downloaded subtitle to the specified movie file and names the sidecar after it', async () => {
		const { movieId, file1080pId } = await seedMultiFileMovie();
		const service = SubtitleDownloadService.getInstance();

		const result = await service.downloadForMovie(movieId, buildSearchResult(), {
			movieFileId: file1080pId
		});

		expect(result.path).toContain('Test.Movie.2024.1080p.en.srt');

		const savedSubtitles = await testDb.db.select().from(subtitles);
		expect(savedSubtitles).toHaveLength(1);
		expect(savedSubtitles[0].movieFileId).toBe(file1080pId);
	});

	it('does not clobber an existing subtitle linked to a different movie file', async () => {
		const { movieId, file2160pId, file1080pId } = await seedMultiFileMovie();

		await testDb.db.insert(subtitles).values({
			id: 'existing-2160p-sub',
			movieId,
			movieFileId: file2160pId,
			relativePath: 'Test.Movie.2024.2160p.en.srt',
			language: 'en',
			format: 'srt'
		});

		const service = SubtitleDownloadService.getInstance();
		const result = await service.downloadForMovie(movieId, buildSearchResult(), {
			movieFileId: file1080pId
		});

		expect(result.wasUpgrade).toBe(false);
		expect(result.replacedSubtitleId).toBeUndefined();

		const savedSubtitles = await testDb.db.select().from(subtitles);
		expect(savedSubtitles).toHaveLength(2);
		expect(savedSubtitles.find((s) => s.id === 'existing-2160p-sub')).toBeTruthy();
		expect(savedSubtitles.find((s) => s.movieFileId === file1080pId)).toBeTruthy();
	});

	it('uses result.movieFileId when no explicit movieFileId option is provided', async () => {
		const { movieId, file1080pId } = await seedMultiFileMovie();
		const service = SubtitleDownloadService.getInstance();

		const result = await service.downloadForMovie(
			movieId,
			buildSearchResult({ movieFileId: file1080pId })
		);

		expect(result.path).toContain('Test.Movie.2024.1080p.en.srt');

		const savedSubtitles = await testDb.db.select().from(subtitles);
		expect(savedSubtitles).toHaveLength(1);
		expect(savedSubtitles[0].movieFileId).toBe(file1080pId);
	});

	it('gives the explicit movieFileId option precedence over result.movieFileId when both differ', async () => {
		const { movieId, file2160pId, file1080pId } = await seedMultiFileMovie();
		const service = SubtitleDownloadService.getInstance();

		// result.movieFileId points to 2160p, but the explicit option forces 1080p.
		const result = await service.downloadForMovie(
			movieId,
			buildSearchResult({ movieFileId: file2160pId }),
			{ movieFileId: file1080pId }
		);

		// Sidecar and stored movie_file_id follow the winning (explicit) option.
		expect(result.path).toContain('Test.Movie.2024.1080p.en.srt');

		const savedSubtitles = await testDb.db.select().from(subtitles);
		expect(savedSubtitles).toHaveLength(1);
		expect(savedSubtitles[0].movieFileId).toBe(file1080pId);
	});

	it('rejects a movieFileId that does not exist', async () => {
		await seedMultiFileMovie();
		const service = SubtitleDownloadService.getInstance();

		await expect(
			service.downloadForMovie('movie-1', buildSearchResult(), {
				movieFileId: 'nonexistent-file-id'
			})
		).rejects.toThrow('No file found for movie movie-1 with movieFileId nonexistent-file-id');

		expect(providerDownloadMock).not.toHaveBeenCalled();
	});

	it('rejects a movieFileId belonging to a different movie', async () => {
		const { file1080pId } = await seedMultiFileMovie();

		const rootFolderId = 'root-movie-2';
		const movie2Id = 'movie-2';
		await testDb.db.insert(rootFolders).values({
			id: rootFolderId,
			name: 'Movies 2',
			path: `${ROOT_PATH}-2`,
			mediaType: 'movie'
		});
		await testDb.db.insert(movies).values({
			id: movie2Id,
			tmdbId: 102,
			title: 'Other Movie',
			path: 'Other Movie (2024)',
			rootFolderId
		});

		const service = SubtitleDownloadService.getInstance();
		await expect(
			service.downloadForMovie(movie2Id, buildSearchResult(), {
				movieFileId: file1080pId
			})
		).rejects.toThrow(`No file found for movie ${movie2Id} with movieFileId ${file1080pId}`);

		expect(providerDownloadMock).not.toHaveBeenCalled();
	});

	it('detects the real format from content and ignores the provider-claimed format', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		providerDownloadMock.mockResolvedValue(
			Buffer.from('[Script Info]\nScriptType: v4.00+\n[Events]\n', 'utf-8')
		);

		const result = await service.downloadForMovie(movieId, buildSearchResult({ format: 'srt' }));

		expect(result.path.endsWith('.ass')).toBe(true);
		expect(result.format).toBe('ass');
		const rows = await testDb.db.select().from(subtitles);
		expect(rows[0].format).toBe('ass');
	});

	it('saves a Windows-1252 subtitle as UTF-8 with its accents', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		providerDownloadMock.mockResolvedValue(
			Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nDéjà façonné\n', 'latin1')
		);

		const result = await service.downloadForMovie(movieId, buildSearchResult());

		const saved = await fsPromises.readFile(result.path, 'utf-8');
		expect(saved).toContain('Déjà façonné');
		expect(saved).not.toContain('�');
	});

	it('detects VTT content', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		providerDownloadMock.mockResolvedValue(
			Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n', 'utf-8')
		);

		const result = await service.downloadForMovie(movieId, buildSearchResult({ format: 'srt' }));

		expect(result.path.endsWith('.vtt')).toBe(true);
	});

	it('acquires the provider rate limit before downloading', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		await service.downloadForMovie(movieId, buildSearchResult());

		expect(acquireRateLimitMock).toHaveBeenCalledWith('provider-1');
	});

	it('rejects content that is not a recognizable subtitle format', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		providerDownloadMock.mockResolvedValue(Buffer.from('just some random text', 'utf-8'));

		await expect(service.downloadForMovie(movieId, buildSearchResult())).rejects.toThrow(
			'not a recognized subtitle format'
		);
		expect((await testDb.db.select().from(subtitles)).length).toBe(0);
		expect((await testDb.db.select().from(subtitleHistory)).length).toBe(0);
	});

	it('selects the language-matching entry from a provider zip archive', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		providerDownloadMock.mockResolvedValue(
			buildZip({
				'Movie.fr.srt': '1\n00:00:00,000 --> 00:00:01,000\nFRENCH\n',
				'Movie.en.srt': '1\n00:00:00,000 --> 00:00:01,000\nENGLISH\n'
			})
		);

		const result = await service.downloadForMovie(movieId, buildSearchResult({ language: 'en' }));

		const saved = await fsPromises.readFile(result.path, 'utf-8');
		expect(saved).toContain('ENGLISH');
	});

	it('downloads a season pack once, and never again for an episode it lacks', async () => {
		const [first, second, missing] = await seedSeason();
		const service = SubtitleDownloadService.getInstance();
		providerDownloadMock.mockResolvedValue(
			buildZip({ 'Show.S01E01.srt': SRT_CONTENT, 'Show.S01E02.srt': SRT_CONTENT })
		);
		const pack = buildSearchResult({ providerSubtitleId: 'season-pack' });

		await service.downloadForEpisode(first, pack);
		await service.downloadForEpisode(second, pack);
		await expect(service.downloadForEpisode(missing, pack)).rejects.toThrow('no entry for S01E03');
		expect(providerDownloadMock).toHaveBeenCalledTimes(1);

		// The next run finds the pack again: it is refused without a download, even
		// when the archive itself is no longer kept.
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60 * 60 * 1000 });
		try {
			await expect(service.downloadForEpisode(missing, pack)).rejects.toBeInstanceOf(
				CandidateRefusedError
			);
		} finally {
			vi.useRealTimers();
		}
		expect(providerDownloadMock).toHaveBeenCalledTimes(1);
		expect(acquireRateLimitMock).toHaveBeenCalledTimes(1);
	});

	it('uses the sole entry from a single-entry zip archive', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		providerDownloadMock.mockResolvedValue(buildZip({ 'Whatever.en.srt': SRT_CONTENT }));

		const result = await service.downloadForMovie(movieId, buildSearchResult());
		expect(result.path.endsWith('.srt')).toBe(true);
	});

	it('cleans up the temp file and leaves no partial sidecar when the atomic rename fails', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();
		mockedRename.mockRejectedValueOnce(new Error('EXDEV: cross-device link'));

		await expect(service.downloadForMovie(movieId, buildSearchResult())).rejects.toThrow(
			'Failed to write subtitle file'
		);

		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		const entries = await fsPromises.readdir(mediaDir);
		expect(entries.filter((name) => name.endsWith('.tmp'))).toHaveLength(0);
		expect(entries.filter((name) => name.endsWith('.srt'))).toHaveLength(0);
		expect((await testDb.db.select().from(subtitles)).length).toBe(0);
		expect((await testDb.db.select().from(subtitleHistory)).length).toBe(0);
	});

	it('writes exactly one history row for an upgrade and records replacedSubtitleId', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		const existingRelativePath = 'Test.Movie.2024.en.srt';
		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		await fsPromises.mkdir(mediaDir, { recursive: true });
		await fsPromises.writeFile(`${mediaDir}/${existingRelativePath}`, 'old content');

		await testDb.db.insert(subtitles).values({
			id: 'old-sub',
			movieId,
			relativePath: existingRelativePath,
			language: 'en',
			format: 'srt',
			matchScore: 40
		});

		const result = await service.downloadForMovie(movieId, buildSearchResult({ matchScore: 90 }));

		expect(result.wasUpgrade).toBe(true);
		expect(result.replacedSubtitleId).toBe('old-sub');

		const rows = await testDb.db.select().from(subtitles);
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(result.subtitleId);

		const historyRows = await testDb.db.select().from(subtitleHistory);
		expect(historyRows).toHaveLength(1);
		expect(historyRows[0].action).toBe('upgraded');
		expect(historyRows[0].replacedSubtitleId).toBe('old-sub');

		// Same path overwritten -> only a Modified notify follows the upgrade.
		expect(notifierQueueUpdateMock).toHaveBeenCalledWith(result.path, 'Modified', 'upgrade');
	});

	it('restores the previous file and row when the DB transaction fails', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		const existingRelativePath = 'Test.Movie.2024.en.srt';
		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		await fsPromises.mkdir(mediaDir, { recursive: true });
		await fsPromises.writeFile(`${mediaDir}/${existingRelativePath}`, 'old content');

		await testDb.db.insert(subtitles).values({
			id: 'old-sub',
			movieId,
			relativePath: existingRelativePath,
			language: 'en',
			format: 'srt'
		});

		const txSpy = vi.spyOn(testDb.db, 'transaction').mockImplementation(() => {
			throw new Error('transaction failed');
		});
		try {
			await expect(service.downloadForMovie(movieId, buildSearchResult())).rejects.toThrow(
				'transaction failed'
			);
		} finally {
			txSpy.mockRestore();
		}

		expect(await fsPromises.readFile(`${mediaDir}/${existingRelativePath}`, 'utf-8')).toBe(
			'old content'
		);
		const rows = await testDb.db.select().from(subtitles);
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe('old-sub');
		expect((await testDb.db.select().from(subtitleHistory)).length).toBe(0);
	});

	it('preserves an untracked sidecar at the deterministic path when the DB transaction fails', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		const finalName = 'Test.Movie.2024.en.srt';
		await fsPromises.mkdir(mediaDir, { recursive: true });
		await fsPromises.writeFile(`${mediaDir}/${finalName}`, 'untracked original');

		const txSpy = vi.spyOn(testDb.db, 'transaction').mockImplementation(() => {
			throw new Error('transaction failed');
		});
		try {
			await expect(service.downloadForMovie(movieId, buildSearchResult())).rejects.toThrow(
				'transaction failed'
			);
		} finally {
			txSpy.mockRestore();
		}

		// The untracked file is the only copy we know of: never destroy it.
		expect(await fsPromises.readFile(`${mediaDir}/${finalName}`, 'utf-8')).toBe(
			'untracked original'
		);
	});

	it('notifies media servers when a subtitle is created', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		const result = await service.downloadForMovie(movieId, buildSearchResult());

		expect(notifierQueueUpdateMock).toHaveBeenCalledWith(result.path, 'Created', 'import');
	});

	it('notifies media servers when a subtitle is deleted', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		await fsPromises.mkdir(mediaDir, { recursive: true });
		await fsPromises.writeFile(`${mediaDir}/gone.en.srt`, SRT_CONTENT);
		await testDb.db.insert(subtitles).values({
			id: 'sub-to-delete',
			movieId,
			relativePath: 'gone.en.srt',
			language: 'en',
			format: 'srt'
		});

		await service.delete('sub-to-delete');

		expect(notifierQueueUpdateMock).toHaveBeenCalledWith(
			resolve(mediaDir, 'gone.en.srt'),
			'Deleted',
			'delete'
		);
		expect((await testDb.db.select().from(subtitles)).length).toBe(0);
		const historyRows = await testDb.db.select().from(subtitleHistory);
		expect(historyRows).toHaveLength(1);
		expect(historyRows[0].action).toBe('deleted');
	});

	it('resets the search backoff for the owner when a subtitle is deleted', async () => {
		const movieId = await seedMovie();
		const service = SubtitleDownloadService.getInstance();

		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		await fsPromises.mkdir(mediaDir, { recursive: true });
		await fsPromises.writeFile(`${mediaDir}/backoff.en.srt`, SRT_CONTENT);
		await testDb.db.insert(subtitles).values({
			id: 'sub-backoff',
			movieId,
			relativePath: 'backoff.en.srt',
			language: 'en',
			format: 'srt'
		});
		await testDb.db.insert(subtitleSearchState).values({
			ownerType: 'movie',
			ownerId: movieId,
			requirementKey: 'en|regular|any',
			failedAttempts: 30,
			firstSearchAt: '2026-01-01T00:00:00.000Z',
			lastSearchAt: '2026-12-20T00:00:00.000Z'
		});

		await service.delete('sub-backoff');

		expect(await testDb.db.select().from(subtitleSearchState)).toHaveLength(0);
	});

	it('rejects download replacement when the destination is a symlink', async () => {
		const movieId = await seedMovie();
		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		const outsideDir = `${ROOT_PATH}-outside`;
		const outsidePath = `${outsideDir}/existing.srt`;
		const destination = `${mediaDir}/Test.Movie.2024.en.srt`;
		await fsPromises.mkdir(mediaDir, { recursive: true });
		await fsPromises.mkdir(outsideDir, { recursive: true });
		await fsPromises.writeFile(outsidePath, 'outside');
		await fsPromises.symlink(outsidePath, destination);

		await expect(
			SubtitleDownloadService.getInstance().downloadForMovie(movieId, buildSearchResult())
		).rejects.toThrow('symlink');
		expect(await fsPromises.readFile(outsidePath, 'utf8')).toBe('outside');
		expect((await fsPromises.lstat(destination)).isSymbolicLink()).toBe(true);
	});

	it('does not unlink a symlinked subtitle during delete', async () => {
		const movieId = await seedMovie();
		const mediaDir = `${ROOT_PATH}/Test Movie (2024)`;
		const target = `${mediaDir}/safe-target.srt`;
		const link = `${mediaDir}/gone.en.srt`;
		await fsPromises.mkdir(mediaDir, { recursive: true });
		await fsPromises.writeFile(target, SRT_CONTENT);
		await fsPromises.symlink(target, link);
		await testDb.db.insert(subtitles).values({
			id: 'symlink-delete',
			movieId,
			relativePath: 'gone.en.srt',
			language: 'en',
			format: 'srt'
		});

		await SubtitleDownloadService.getInstance().delete('symlink-delete');

		expect(await fsPromises.readFile(target, 'utf8')).toBe(SRT_CONTENT);
		expect((await fsPromises.lstat(link)).isSymbolicLink()).toBe(true);
	});

	it('does not clobber a row for another file when a multi-file movie has no movieFileId', async () => {
		const { movieId } = await seedMultiFileMovie();

		await testDb.db.insert(subtitles).values({
			id: 'legacy-sub',
			movieId,
			movieFileId: null,
			relativePath: 'Legacy.en.srt',
			language: 'en',
			format: 'srt'
		});

		const service = SubtitleDownloadService.getInstance();
		const result = await service.downloadForMovie(movieId, buildSearchResult());

		expect(result.wasUpgrade).toBe(false);
		expect(result.replacedSubtitleId).toBeUndefined();

		const rows = await testDb.db.select().from(subtitles);
		expect(rows).toHaveLength(2);
		expect(rows.find((row) => row.id === 'legacy-sub')).toBeTruthy();
	});

	describe('embedded extraction', () => {
		const requirement = { tag: 'fr', variant: 'regular' as const, accessibility: 'any' as const };
		const opts = { allowText: true, allowImage: false };

		it('writes the track next to the video, records it as extracted and does not sync it', async () => {
			const movieId = await seedMovie();
			extractEmbeddedMock.mockResolvedValue({
				content: Buffer.from(SRT_CONTENT),
				format: 'srt',
				track: {
					index: 6,
					codec: 'subrip',
					kind: 'text',
					language: 'fr',
					forced: false,
					hearingImpaired: false,
					commentary: false
				},
				method: 'copy',
				cueCount: 120
			});

			const service = SubtitleDownloadService.getInstance();
			const result = await service.extractEmbeddedForMovie(movieId, requirement, opts);

			expect(extractEmbeddedMock).toHaveBeenCalledWith(
				expect.stringMatching(/Test Movie \(2024\)[\\/]Test\.Movie\.2024\.mkv$/),
				requirement,
				opts
			);
			expect(result?.path).toMatch(/Test\.Movie\.2024\.fr\.srt$/);
			expect(result?.wasSynced).toBe(false);
			expect(syncSubtitleMock).not.toHaveBeenCalled();
			expect(await fsPromises.readFile(result!.path, 'utf8')).toBe(SRT_CONTENT);

			const [row] = await testDb.db.select().from(subtitles);
			expect(row).toMatchObject({
				language: 'fr',
				providerId: null,
				providerSubtitleId: 'stream:6',
				matchScore: null,
				movieFileId: 'movie-file-1'
			});
			const [history] = await testDb.db.select().from(subtitleHistory);
			expect(history).toMatchObject({ action: 'extracted', providerName: 'Embedded track' });
		});

		it('does not read the file when its scanned subtitle languages cannot match', async () => {
			const movieId = await seedMovie();
			await testDb.db
				.update(movieFiles)
				.set({ mediaInfo: { subtitleLanguages: ['eng', 'spa'] } as never });

			const service = SubtitleDownloadService.getInstance();
			const result = await service.extractEmbeddedForMovie(movieId, requirement, opts);

			expect(result).toBeNull();
			expect(extractEmbeddedMock).not.toHaveBeenCalled();
		});

		it('returns null when the video has no matching track', async () => {
			const movieId = await seedMovie();
			extractEmbeddedMock.mockResolvedValue(null);

			const service = SubtitleDownloadService.getInstance();

			expect(await service.extractEmbeddedForMovie(movieId, requirement, opts)).toBeNull();
			expect(await testDb.db.select().from(subtitles)).toHaveLength(0);
		});
	});
});
