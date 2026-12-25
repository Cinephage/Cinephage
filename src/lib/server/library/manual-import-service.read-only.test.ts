import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import {
	albums,
	artists,
	downloadHistory,
	mediaItems,
	movies,
	rootFolders,
	series
} from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';

const testDb: TestDatabase = createTestDb();
const mocks = vi.hoisted(() => ({
	getMovie: vi.fn(),
	validateRootFolder: vi.fn(),
	transferFileWithMode: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('#lib/server/tmdb.js', () => ({ tmdb: { getMovie: mocks.getMovie } }));
vi.mock('#lib/server/library/LibraryAddService.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/LibraryAddService.js')>();
	return { ...actual, validateRootFolder: mocks.validateRootFolder };
});
vi.mock('#lib/server/downloadClients/import/FileTransfer.js', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('#lib/server/downloadClients/import/FileTransfer.js')>();
	return { ...actual, transferFileWithMode: mocks.transferFileWithMode };
});
vi.mock('#lib/logging/index.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
	createChildLogger: vi.fn(() => ({
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: vi.fn()
	}))
}));

const { manualImportService } = await import('./manual-import-service.js');

describe('ManualImportService read-only destinations', () => {
	beforeEach(() => {
		clearTestDb(testDb);
		vi.clearAllMocks();
		mocks.getMovie.mockResolvedValue({
			title: 'Imported Movie',
			original_title: 'Imported Movie',
			release_date: '2024-01-01',
			genres: [],
			production_countries: [],
			belongs_to_collection: null
		});
		mocks.validateRootFolder.mockRejectedValue(new Error('Root folder is read-only'));
	});

	afterAll(() => destroyTestDb(testDb));

	it('rejects a new movie import before transferring the source file', async () => {
		const sourceDir = await mkdtemp(join(tmpdir(), 'cinephage-read-only-import-'));
		const sourcePath = join(sourceDir, 'Imported.Movie.2024.mkv');
		try {
			await writeFile(sourcePath, 'video');
			await testDb.db.insert(rootFolders).values({
				id: 'read-only',
				name: 'Remote movies',
				path: '/remote/movies',
				mediaType: 'movie',
				readOnly: true
			});

			await expect(
				manualImportService.executeImport({
					sourcePath,
					mediaType: 'movie',
					tmdbId: 404,
					importTarget: 'new',
					rootFolderId: 'read-only'
				})
			).rejects.toThrow('Root folder is read-only');

			expect(mocks.transferFileWithMode).not.toHaveBeenCalled();
		} finally {
			await rm(sourceDir, { recursive: true, force: true });
		}
	});

	it('rejects an existing movie import before transferring the source file', async () => {
		const sourceDir = await mkdtemp(join(tmpdir(), 'cinephage-read-only-existing-movie-'));
		const sourcePath = join(sourceDir, 'Existing.Movie.2024.mkv');
		try {
			await writeFile(sourcePath, 'video');
			await testDb.db.insert(rootFolders).values({
				id: 'read-only-movie',
				name: 'Remote movies',
				path: '/remote/movies',
				mediaType: 'movie',
				readOnly: true
			});
			await testDb.db.insert(movies).values({
				id: 'movie-1',
				tmdbId: 405,
				title: 'Existing Movie',
				path: 'Existing Movie (2024)',
				rootFolderId: 'read-only-movie'
			});

			await expect(
				manualImportService.executeImport({
					sourcePath,
					mediaType: 'movie',
					tmdbId: 405,
					importTarget: 'existing'
				})
			).rejects.toThrow('Cannot import to read-only root folder');

			expect(mocks.transferFileWithMode).not.toHaveBeenCalled();

			const [history] = await testDb.db
				.select()
				.from(downloadHistory)
				.where(eq(downloadHistory.movieId, 'movie-1'));
			expect(history.status).toBe('failed');
			expect(history.statusReason).toBe('Cannot import to read-only root folder');
			expect(history.downloadClientName).toBe('Manual Import');
		} finally {
			await rm(sourceDir, { recursive: true, force: true });
		}
	});

	it('rejects an existing TV import before transferring the source file', async () => {
		const sourceDir = await mkdtemp(join(tmpdir(), 'cinephage-read-only-existing-tv-'));
		const sourcePath = join(sourceDir, 'Existing.Show.S01E01.mkv');
		try {
			await writeFile(sourcePath, 'video');
			await testDb.db.insert(rootFolders).values({
				id: 'read-only-tv',
				name: 'Remote TV',
				path: '/remote/tv',
				mediaType: 'tv',
				readOnly: true
			});
			await testDb.db.insert(series).values({
				id: 'series-1',
				tmdbId: 406,
				title: 'Existing Show',
				path: 'Existing Show',
				rootFolderId: 'read-only-tv'
			});

			await expect(
				manualImportService.executeImport({
					sourcePath,
					mediaType: 'tv',
					tmdbId: 406,
					importTarget: 'existing'
				})
			).rejects.toThrow('Cannot import to read-only root folder');

			expect(mocks.transferFileWithMode).not.toHaveBeenCalled();

			const [history] = await testDb.db
				.select()
				.from(downloadHistory)
				.where(eq(downloadHistory.seriesId, 'series-1'));
			expect(history.status).toBe('failed');
			expect(history.statusReason).toBe('Cannot import to read-only root folder');
		} finally {
			await rm(sourceDir, { recursive: true, force: true });
		}
	});

	it('records a successful import as a two-state "imported" history row', async () => {
		await testDb.db.insert(rootFolders).values({
			id: 'success-root',
			name: 'Movies',
			path: '/movies',
			mediaType: 'movie'
		});
		await testDb.db.insert(movies).values({
			id: 'movie-success-1',
			tmdbId: 777,
			title: 'Imported Movie',
			path: 'Imported Movie (2024)',
			rootFolderId: 'success-root'
		});
		const service = manualImportService as unknown as {
			recordImportHistory: (
				request: { sourcePath?: string; mediaType: 'movie' | 'tv'; tmdbId: number },
				outcome: { success: true; result: Record<string, unknown> }
			) => Promise<void>;
		};

		const destDir = await mkdtemp(join(tmpdir(), 'cinephage-history-success-'));
		const importedPath = join(destDir, 'Imported Movie (2024).mkv');
		try {
			await writeFile(importedPath, 'x'.repeat(1234));

			await service.recordImportHistory(
				{
					sourcePath: '/downloads/Imported.Movie.2024.1080p.WEB-DL.x264-GROUP.mkv',
					mediaType: 'movie',
					tmdbId: 777
				},
				{
					success: true,
					result: {
						mediaType: 'movie',
						libraryId: 'movie-success-1',
						importedPath,
						importedPaths: [importedPath],
						transferMode: 'hardlink'
					}
				}
			);

			const [history] = await testDb.db
				.select()
				.from(downloadHistory)
				.where(eq(downloadHistory.movieId, 'movie-success-1'));
			expect(history.status).toBe('imported');
			expect(history.statusReason).toBeNull();
			expect(history.transferMode).toBe('hardlink');
			expect(history.downloadClientName).toBe('Manual Import');
			expect(history.indexerName).toBe('Manual');
			expect(history.size).toBe(1234);
			expect(history.quality).toMatchObject({ resolution: '1080p', source: 'webdl' });
			expect(history.releaseGroup).toBe('GROUP');
		} finally {
			await rm(destDir, { recursive: true, force: true });
		}
	});

	it('records a successful manual music import as a history row per album, resolvable by mediaItemId', async () => {
		await testDb.db
			.insert(mediaItems)
			.values({ id: 'mi-success', kind: 'album', title: 'Imported Album', year: 2026 });
		await testDb.db.insert(artists).values({ id: 'artist-success', name: 'Test Artist' });
		await testDb.db.insert(albums).values({
			id: 'album-success',
			mediaItemId: 'mi-success',
			artistId: 'artist-success',
			title: 'Imported Album',
			year: 2026
		});

		const service = manualImportService as unknown as {
			recordImportHistory: (
				request: { sourcePath?: string; mediaType: 'music'; musicId: unknown },
				outcome: { success: true; result: Record<string, unknown> }
			) => Promise<void>;
		};

		await service.recordImportHistory(
			{
				sourcePath: '/downloads/Artist - Imported Album [2026]',
				mediaType: 'music',
				musicId: { kind: 'album', id: 'album-success' }
			},
			{
				success: true,
				result: {
					mediaType: 'music',
					musicId: { kind: 'album', id: 'album-success' },
					importedAlbumIds: ['album-success'],
					importedAlbumFiles: [
						{
							albumId: 'album-success',
							files: [
								{
									relativePath: '01 - Track One.flac',
									trackId: null,
									sizeBytes: 30_000_000,
									format: 'flac',
									bitrateKbps: null,
									bitDepth: 24,
									sampleRateHz: 96000
								},
								{
									relativePath: '02 - Track Two.flac',
									trackId: null,
									sizeBytes: 28_000_000,
									format: 'flac',
									bitrateKbps: null,
									bitDepth: 24,
									sampleRateHz: 96000
								}
							]
						}
					],
					libraryId: 'album-success',
					importedPath: '/music/Test Artist/Imported Album (2026)',
					importedPaths: ['/music/Test Artist/Imported Album (2026)'],
					transferMode: 'copy'
				}
			}
		);

		const [history] = await testDb.db
			.select()
			.from(downloadHistory)
			.where(eq(downloadHistory.mediaItemId, 'mi-success'));
		expect(history.status).toBe('imported');
		expect(history.downloadClientName).toBe('Manual Import');
		expect(history.indexerName).toBe('Manual');
		expect(history.transferMode).toBe('copy');
		expect(history.movieId).toBeNull();
		expect(history.seriesId).toBeNull();
		expect(history.size).toBe(58_000_000);
		expect(history.quality).toEqual({ codec: 'FLAC', source: '24-bit', hdr: '96 kHz' });
	});

	it('records a single-track manual music import with its own size and quality, same as a full album', async () => {
		await testDb.db
			.insert(mediaItems)
			.values({ id: 'mi-track', kind: 'album', title: 'Single Track Album', year: 2026 });
		await testDb.db.insert(artists).values({ id: 'artist-track', name: 'Test Artist' });
		await testDb.db.insert(albums).values({
			id: 'album-track',
			mediaItemId: 'mi-track',
			artistId: 'artist-track',
			title: 'Single Track Album',
			year: 2026
		});

		const service = manualImportService as unknown as {
			recordImportHistory: (
				request: {
					sourcePath?: string;
					selectedFilePath?: string;
					mediaType: 'music';
					musicId: unknown;
				},
				outcome: { success: true; result: Record<string, unknown> }
			) => Promise<void>;
		};

		// The wizard only sends selectedFilePath for a single-track pick - the
		// album folder stays in sourcePath for tracklist matching, but the
		// history title should come from the one file actually imported.
		const albumFolder = '/downloads/Artist - Single Track Album [2026]';
		const buildRequest = (fileName: string) => ({
			sourcePath: albumFolder,
			selectedFilePath: `${albumFolder}/${fileName}`,
			mediaType: 'music' as const,
			musicId: { kind: 'album' as const, id: 'album-track' }
		});
		const buildResult = (fileName: string, relativePath: string) => ({
			mediaType: 'music',
			musicId: { kind: 'album', id: 'album-track' },
			importedAlbumIds: ['album-track'],
			importedAlbumFiles: [
				{
					albumId: 'album-track',
					files: [
						{
							relativePath,
							trackId: null,
							sizeBytes: 8_400_000,
							format: 'mp3',
							bitrateKbps: 320,
							bitDepth: null,
							sampleRateHz: 44100
						}
					]
				}
			],
			libraryId: 'album-track',
			importedPath: '/music/Test Artist/Single Track Album (2026)',
			importedPaths: ['/music/Test Artist/Single Track Album (2026)'],
			transferMode: 'copy'
		});

		await service.recordImportHistory(buildRequest('04 - Babylon.mp3'), {
			success: true,
			result: buildResult('04 - Babylon.mp3', '04 - Babylon.mp3')
		});
		// A second, different track imported afterwards from the same release
		// folder must not collapse into the first track's Activity entry - the
		// Activity list folds history rows that share a release title, and
		// before this fix every track import used the album folder's name.
		await service.recordImportHistory(buildRequest('03 - Pink Clouding.mp3'), {
			success: true,
			result: buildResult('03 - Pink Clouding.mp3', '03 - Pink Clouding.mp3')
		});

		const history = await testDb.db
			.select()
			.from(downloadHistory)
			.where(eq(downloadHistory.mediaItemId, 'mi-track'));
		expect(history).toHaveLength(2);
		expect(history.every((row) => row.status === 'imported')).toBe(true);
		expect(history.every((row) => row.size === 8_400_000)).toBe(true);
		expect(history.every((row) => row.quality !== null)).toBe(true);
		const titles = history.map((row) => row.title).sort();
		expect(titles).toEqual(['03 - Pink Clouding.mp3', '04 - Babylon.mp3']);
	});

	it('records a failed manual music import as a history row with no mediaItemId', async () => {
		const service = manualImportService as unknown as {
			recordImportHistory: (
				request: { sourcePath?: string; mediaType: 'music'; musicId: unknown },
				outcome: { success: false; error: unknown }
			) => Promise<void>;
		};

		await service.recordImportHistory(
			{
				sourcePath: '/downloads/Artist - Broken Album [2026]',
				mediaType: 'music',
				musicId: { kind: 'album', id: 'does-not-exist' }
			},
			{ success: false, error: new Error('Album not found') }
		);

		const rows = await testDb.db
			.select()
			.from(downloadHistory)
			.where(eq(downloadHistory.statusReason, 'Album not found'));
		expect(rows).toHaveLength(1);
		expect(rows[0].status).toBe('failed');
		expect(rows[0].mediaItemId).toBeNull();
	});
});
