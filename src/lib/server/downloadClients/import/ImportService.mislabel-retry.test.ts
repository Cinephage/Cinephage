/**
 * After a proven mislabel, another release is searched for and grabbed for an
 * item that has a file.
 *
 * Everything from the import to the grab decision is real: the audio guard, the
 * blocklist, the search and its gates, scoring and the grab pipeline. Fakes are
 * the probe, the results of the indexers and the download client.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { createSearchRelease } from '../../../../test/fixtures/releases.js';
import {
	blocklist,
	customFormats,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	indexers,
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

const CLIENT = {
	id: 'client-1',
	name: 'client',
	implementation: 'sabnzbd',
	enabled: true,
	host: 'localhost',
	port: 8080,
	useSsl: false
};
const addDownload = vi.fn();
vi.mock('../DownloadClientManager', () => {
	const instance = { addDownload, removeDownload: vi.fn() };
	return {
		getDownloadClientManager: () => ({
			getClientInstance: vi.fn().mockResolvedValue(instance),
			getEnabledClients: vi.fn().mockResolvedValue([]),
			getClientForProtocol: vi.fn().mockResolvedValue({ client: CLIENT, instance })
		})
	};
});

const INDEXER = {
	id: 'indexer-1',
	name: 'Indexer',
	definitionId: 'newznab',
	enabled: true,
	baseUrl: 'https://indexer.example',
	alternateUrls: [],
	priority: 1,
	protocol: 'usenet',
	enableAutomaticSearch: true,
	enableInteractiveSearch: true
};
const CAPABILITIES = {
	search: { available: true, supportedParams: [] },
	movieSearch: { available: true, supportedParams: [] },
	tvSearch: { available: true, supportedParams: [] },
	categories: new Map([
		[2000, 'Movies'],
		[5000, 'TV']
	]),
	supportsPagination: false,
	supportsInfoHash: false,
	limitMax: 100,
	limitDefault: 100
};
const searchEnhanced = vi.fn();
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		searchEnhanced,
		getIndexers: async () => [INDEXER],
		getIndexer: async () => INDEXER,
		getIndexerInstance: async () => null,
		getDefinitionCapabilities: () => CAPABILITIES,
		getDefinition: () => ({ features: {} })
	})
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getMovieSearchTitles: vi.fn(async () => []),
	getSeriesSearchTitles: vi.fn(async () => []),
	fetchAndStoreMovieAlternateTitles: vi.fn(async () => 0),
	fetchAndStoreSeriesAlternateTitles: vi.fn(async () => 0)
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: { extractMediaInfo }
}));

const summaries: unknown[] = [];
vi.mock('#lib/server/notifications/core/delivery.js', () => ({
	getNotificationDeliveryService: () => ({
		publish: async (_event: string, payload: Record<string, unknown>) => {
			summaries.push(payload.summary);
		}
	})
}));

const { ImportService } = await import('./ImportService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const { getDownloadMonitor } = await import('../monitoring/DownloadMonitorService');
// The monitor loads the search on demand. Do it here, not within a test's timeout.
await import('#lib/server/library/searchOnAdd/index.js');
await import('#lib/server/downloads/MultiSeasonSearchStrategy.js');

const GERMAN_AUDIO: FormatCondition = {
	name: 'German',
	type: 'language',
	language: 'de',
	required: true,
	negate: false
};

function probed(language: string) {
	return {
		videoCodec: 'h264',
		width: 1280,
		height: 720,
		audioLanguages: [language],
		streams: {
			container: 'mkv',
			video: null,
			audio: [{ index: 1, codec: 'ac3', language, default: true, forced: false }],
			subtitle: []
		}
	};
}

/** The indexers offer the mislabelled release first, then another one. */
function offer(...titles: string[]) {
	searchEnhanced.mockResolvedValue({
		releases: titles.map((title, index) =>
			createSearchRelease({
				title,
				guid: title,
				protocol: 'usenet',
				infoHash: undefined,
				size: 8_000_000_000,
				downloadUrl: `https://indexer.example/${index}`,
				totalScore: 1000 - index
			})
		),
		rejectedCount: 0
	});
}

let rootDir: string;
let downloadDir: string;

beforeEach(async () => {
	vi.clearAllMocks();
	clearTestDb(testDb);
	summaries.length = 0;
	addDownload.mockResolvedValue('nzo-2');
	extractMediaInfo.mockResolvedValue(probed('eng'));
	rootDir = await mkdtemp(join(tmpdir(), 'cinephage-retry-root-'));
	downloadDir = await mkdtemp(join(tmpdir(), 'cinephage-retry-dl-'));
	ImportService.resetInstance();
	await testDb.db
		.insert(indexers)
		.values({ id: 'indexer-1', name: 'Indexer', definitionId: 'newznab', baseUrl: INDEXER.baseUrl })
		.onConflictDoNothing();
	await testDb.db.insert(downloadClients).values(CLIENT).onConflictDoNothing();
	await testDb.db
		.insert(scoringProfiles)
		.values({
			id: 'resolution',
			name: 'Resolution',
			isDefault: true,
			upgradesAllowed: true,
			minScore: 0,
			minScoreIncrement: 0,
			formatScores: { 'resolution-1080p': 100, 'german-audio': 500 }
		})
		.onConflictDoNothing();
	await testDb.db
		.insert(customFormats)
		.values({
			id: 'german-audio',
			name: 'German audio',
			category: 'audio',
			conditions: [GERMAN_AUDIO],
			enabled: true
		})
		.onConflictDoNothing();
	await testDb.db
		.insert(languageProfiles)
		.values({
			id: 'german',
			name: 'German',
			audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
			subtitles: []
		})
		.onConflictDoNothing();
	await testDb.db
		.insert(languageSettings)
		.values({ id: 'singleton', defaultProfileId: 'german' })
		.onConflictDoUpdate({ target: languageSettings.id, set: { defaultProfileId: 'german' } });
});

afterEach(async () => {
	await rm(rootDir, { recursive: true, force: true });
	await rm(downloadDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

async function addRootFolder(mediaType: 'movie' | 'tv', folder: string) {
	const id = randomUUID();
	await testDb.db
		.insert(rootFolders)
		.values({ id, name: mediaType, path: join(rootDir, mediaType), mediaType });
	const path = join(rootDir, mediaType, folder);
	await mkdir(path, { recursive: true });
	return { id, oldFile: join(path, 'Old.mkv') };
}

async function importMislabelled(
	method: 'importMovie' | 'importSeries',
	target: Partial<typeof downloadQueue.$inferInsert> & { title: string }
) {
	// Its own folder, as from a real client: a finished import removes it
	const outputPath = join(downloadDir, target.title);
	await mkdir(outputPath);
	const source = join(outputPath, `${target.title}.mkv`);
	await writeFile(source, 'new');
	await truncate(source, 60 * 1024 * 1024);
	const id = randomUUID();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT.id,
		downloadId: 'nzo-1',
		indexerId: 'indexer-1',
		protocol: 'usenet',
		status: 'importing',
		isAutomatic: true,
		outputPath,
		...target
	});
	const [queueItem] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	const service = ImportService.getInstance() as unknown as Record<
		typeof method,
		(...args: unknown[]) => Promise<{ success: boolean }>
	>;
	const worker = new ImportWorker({ queueItemId: id, mediaType: 'movie', title: 'Test' });
	const result = await service[method](queueItem, worker, {}, true);
	await (getDownloadMonitor() as unknown as { lastResearch: Promise<void> }).lastResearch;
	const [grabbed] = await testDb.db
		.select()
		.from(downloadQueue)
		.where(eq(downloadQueue.downloadId, 'nzo-2'));
	return { result, grabbed };
}

describe('search after a mislabelled upgrade', () => {
	it('grabs another release for a movie that has a file', async () => {
		const mislabelled = 'Test.Movie.2026.German.1080p.WEB-DL.H264-BAD';
		const other = 'Test.Movie.2026.German.1080p.WEB-DL.H264-GOOD';
		const { id: rootFolderId, oldFile } = await addRootFolder('movie', 'Test Movie (2026)');
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 42,
			title: 'Test Movie',
			year: 2026,
			path: 'Test Movie (2026)',
			rootFolderId,
			monitored: true,
			hasFile: true
		});
		await testDb.db.insert(movieFiles).values({
			movieId,
			relativePath: 'Old.mkv',
			sceneName: 'Test.Movie.2026.German.720p.HDTV.H264-OLD',
			size: 3,
			quality: { resolution: '720p', source: 'hdtv' },
			mediaInfo: probed('ger') as typeof movieFiles.$inferInsert.mediaInfo
		});
		await writeFile(oldFile, 'old');
		offer(mislabelled, other);

		const { result, grabbed } = await importMislabelled('importMovie', {
			title: mislabelled,
			movieId
		});

		expect(result.success).toBe(false);
		expect(await readFile(oldFile, 'utf8')).toBe('old');
		expect(addDownload).toHaveBeenCalledTimes(1);
		expect(grabbed).toMatchObject({ title: other, movieId, isAutomatic: true, isUpgrade: true });
	});

	it('grabs another release for an episode that has a file', async () => {
		const mislabelled = 'Test.Show.S01E01.German.1080p.WEB-DL.H264-BAD';
		const other = 'Test.Show.S01E01.German.1080p.WEB-DL.H264-GOOD';
		const { id: rootFolderId, oldFile } = await addRootFolder('tv', 'Test Show (2026)');
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 43,
			title: 'Test Show',
			year: 2026,
			path: 'Test Show (2026)',
			rootFolderId,
			monitored: true
		});
		const seasonId = randomUUID();
		await testDb.db
			.insert(seasons)
			.values({ id: seasonId, seriesId, seasonNumber: 1, monitored: true });
		const episodeIds = Array.from({ length: 4 }, () => randomUUID());
		await testDb.db.insert(episodes).values(
			episodeIds.map((id, index) => ({
				id,
				seriesId,
				seasonId,
				seasonNumber: 1,
				episodeNumber: index + 1,
				airDate: '2020-01-01',
				monitored: true,
				hasFile: index === 0
			}))
		);
		await testDb.db.insert(episodeFiles).values({
			seriesId,
			seasonNumber: 1,
			episodeIds: [episodeIds[0]],
			relativePath: 'Old.mkv',
			sceneName: 'Test.Show.S01E01.German.720p.HDTV.H264-OLD',
			size: 3,
			quality: { resolution: '720p', source: 'hdtv' },
			mediaInfo: probed('ger') as typeof episodeFiles.$inferInsert.mediaInfo
		});
		await writeFile(oldFile, 'old');
		offer(mislabelled, other);

		const { result, grabbed } = await importMislabelled('importSeries', {
			title: mislabelled,
			seriesId,
			seasonNumber: 1,
			episodeIds: [episodeIds[0]]
		});

		expect(result.success).toBe(false);
		expect(await readFile(oldFile, 'utf8')).toBe('old');
		expect(addDownload).toHaveBeenCalledTimes(1);
		expect(grabbed).toMatchObject({
			title: other,
			seriesId,
			episodeIds: [episodeIds[0]],
			isAutomatic: true,
			isUpgrade: true
		});
	});
});

describe('search after an import that lacks the first of two listed languages', () => {
	const mislabelled = 'Test.Movie.2026.German.1080p.WEB-DL.H264-BAD';
	const claim =
		'Release title claims German audio, but the imported audio is English' +
		' - automatic searches will skip this release';
	let movieId: string;

	beforeEach(async () => {
		await testDb.db
			.insert(languageProfiles)
			.values({
				id: 'german-english',
				name: 'German, English',
				audio: { preferOriginal: false, languages: ['de', 'en'], mode: 'prefer' },
				subtitles: []
			})
			.onConflictDoNothing();
		await testDb.db.update(languageSettings).set({ defaultProfileId: 'german-english' });
		const { id: rootFolderId } = await addRootFolder('movie', 'Test Movie (2026)');
		movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 42,
			title: 'Test Movie',
			year: 2026,
			path: 'Test Movie (2026)',
			rootFolderId,
			monitored: true,
			hasFile: false
		});
	});

	const files = () => testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId));
	const reasons = async () =>
		(
			await testDb.db.select().from(downloadHistory).where(eq(downloadHistory.movieId, movieId))
		).map((row) => row.statusReason);

	it('keeps the English file and grabs a release that promises German', async () => {
		const other = 'Test.Movie.2026.German.1080p.WEB-DL.H264-GOOD';
		offer(mislabelled, other);

		const { result, grabbed } = await importMislabelled('importMovie', {
			title: mislabelled,
			movieId
		});

		expect(result.success).toBe(true);
		expect(await files()).toHaveLength(1);
		expect(await testDb.db.select().from(blocklist)).toMatchObject([
			{ title: mislabelled, reason: 'bad_release', message: claim }
		]);
		const reason = `${claim}; a new search was started`;
		expect(await reasons()).toEqual([reason]);
		await vi.waitFor(() =>
			expect(summaries).toContainEqual(expect.stringContaining(`library\n${reason}`))
		);
		expect(addDownload).toHaveBeenCalledTimes(1);
		expect(grabbed).toMatchObject({ title: other, movieId, isAutomatic: true, isUpgrade: true });
	});

	it('searches once and stops when nothing better is offered', async () => {
		offer(mislabelled, 'Test.Movie.2026.1080p.WEB-DL.H264-PLAIN');
		await importMislabelled('importMovie', { title: mislabelled, movieId });
		const searches = searchEnhanced.mock.calls.length;
		expect(searches).toBeGreaterThan(0);

		// The next mislabelled release within a day does not start another search.
		await importMislabelled('importMovie', {
			title: mislabelled.replace('BAD', 'WORSE'),
			downloadId: 'nzo-3',
			movieId
		});

		expect(searchEnhanced).toHaveBeenCalledTimes(searches);
		expect(addDownload).not.toHaveBeenCalled();
		expect((await reasons()).at(-1)).toContain('no new search: ');
	});
});
