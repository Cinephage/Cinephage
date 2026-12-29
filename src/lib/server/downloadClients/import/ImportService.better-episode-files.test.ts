/**
 * A season pack is taken when most of its episodes gain. The import of an
 * automatic one replaces only the library files that it is better than, by the
 * comparison that the grab decision uses.
 *
 * Real files, database, scoring, grab decision, blocklist and download monitor;
 * the probe, the search and the download client are stubs.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	acquisitionIntents,
	blocklist,
	customFormats,
	deadDownloadSearches,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	importFailures,
	indexers,
	languageProfiles,
	languageSettings,
	monitoringSettings,
	rootFolders,
	scoringProfiles,
	seasons,
	series
} from '#lib/server/db/schema.js';
import type { FormatCondition } from '#lib/server/scoring/types.js';
import { parseRelease } from '#lib/server/indexers/parser/index.js';
import { createSearchRelease } from '../../../../test/fixtures/releases.js';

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

vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: vi.fn().mockResolvedValue(undefined),
		getEnabledClients: vi.fn().mockResolvedValue([])
	})
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: {
		extractMediaInfo: (path: string) => extractMediaInfo(path)
	}
}));

const searchBulkEpisodes = vi.fn();
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchBulkEpisodes }
}));

const searchEnhanced = vi.fn();
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced }))
}));
vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getMovieSearchTitles: vi.fn().mockResolvedValue([]),
	getSeriesSearchTitles: vi.fn().mockResolvedValue([])
}));

const { invalidateRootFolderPathCache } = await import('#lib/server/filesystem/path-guard.js');
const { grabService } = await import('#lib/server/downloads/GrabService.js');
const { invalidateFormatCache } = await import('#lib/server/scoring/formats/registry.js');
const { ImportService } = await import('./ImportService');
const { getDownloadMonitor } = await import('../monitoring/DownloadMonitorService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const { MonitoringSearchService } =
	await import('#lib/server/monitoring/search/MonitoringSearchService.js');

const CLIENT_ID = 'dc-better';
const PACK = 'Example.Show.S01.1080p.WEB.x264-NEW';
const NEW_SIZE = 60 * 1024 * 1024;
const SKIP = ' - automatic searches will skip this release';

type QueueRow = typeof downloadQueue.$inferSelect;
type QueueOverrides = Partial<typeof downloadQueue.$inferInsert>;

describe('ImportService and library files that are better than the download', () => {
	let baseDir: string;
	let downloadDir: string;
	let seriesId: string;
	let episodeIds: string[];
	let cleanupUsenetSource: MockInstance<(sourcePath: string) => Promise<void>>;

	beforeEach(async () => {
		clearTestDb(testDb);
		for (const table of [
			acquisitionIntents,
			blocklist,
			customFormats,
			downloadHistory,
			deadDownloadSearches,
			importFailures,
			indexers,
			languageProfiles,
			languageSettings,
			monitoringSettings
		]) {
			testDb.db.delete(table).run();
		}
		// A blocklist entry for an indexer that is not there cannot be written.
		for (const id of ['one', 'two', 'indexer-1']) {
			await testDb.db
				.insert(indexers)
				.values({ id, name: id, definitionId: 'test', baseUrl: 'http://indexer.invalid' });
		}
		await testDb.db.insert(scoringProfiles).values({
			id: 'profile',
			name: 'Resolution only',
			upgradesAllowed: true,
			minScore: 0,
			minScoreIncrement: 10,
			formatScores: {
				'resolution-2160p': 2000,
				'resolution-1080p': 1000,
				'resolution-480p': 100
			}
		});
		extractMediaInfo
			.mockReset()
			.mockResolvedValue({ videoCodec: 'h264', width: 1920, height: 1080 });
		searchBulkEpisodes.mockReset().mockResolvedValue({ results: [], summary: { grabbed: 0 } });
		baseDir = await mkdtemp(join(tmpdir(), 'cinephage-better-'));
		// As deep as a real one: the cleanup refuses to delete anything shorter.
		downloadDir = join(baseDir, 'downloads', 'complete', PACK);
		cleanupUsenetSource = vi.spyOn(
			ImportService.prototype as unknown as {
				cleanupUsenetSource: (sourcePath: string) => Promise<void>;
			},
			'cleanupUsenetSource'
		);
		await testDb.db
			.insert(rootFolders)
			.values({ id: 'rf-tv', name: 'TV', path: join(baseDir, 'tv'), mediaType: 'tv' });
		await testDb.db.insert(downloadClients).values({
			id: CLIENT_ID,
			name: 'client',
			implementation: 'sabnzbd',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		invalidateRootFolderPathCache();
		invalidateFormatCache();
		ImportService.resetInstance();
	});

	afterEach(async () => {
		cleanupUsenetSource.mockRestore();
		await rm(baseDir, { recursive: true, force: true });
	});

	const libraryPath = (relativePath: string) =>
		join(baseDir, 'tv', 'Example Show (2026)', relativePath);

	const exists = (path: string) =>
		access(path).then(
			() => true,
			() => false
		);

	/** One entry per episode: the resolution of its library file, `null` for none. */
	async function seedShow(
		plan: Array<string | null>,
		{ unmonitored = [] as number[], scoringProfileId = 'profile' as string | null } = {}
	) {
		seriesId = randomUUID();
		episodeIds = [];
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 43,
			title: 'Example Show',
			year: 2026,
			path: 'Example Show (2026)',
			rootFolderId: 'rf-tv',
			scoringProfileId,
			monitored: true,
			seasonFolder: true
		});
		const seasonId = randomUUID();
		await testDb.db
			.insert(seasons)
			.values({ id: seasonId, seriesId, seasonNumber: 1, monitored: true });
		for (const [index, resolution] of plan.entries()) {
			const id = randomUUID();
			episodeIds.push(id);
			await testDb.db.insert(episodes).values({
				id,
				seriesId,
				seasonId,
				seasonNumber: 1,
				episodeNumber: index + 1,
				title: 'Episode',
				airDate: '2026-01-01',
				monitored: !unmonitored.includes(index + 1),
				hasFile: resolution !== null
			});
			if (resolution) await addLibraryFile([index + 1], resolution);
		}
	}

	async function addLibraryFile(
		episodeNumbers: number[],
		resolution: string,
		overrides: Partial<typeof episodeFiles.$inferInsert> = {}
	) {
		const token = episodeNumbers.map((episode) => `E0${episode}`).join('');
		const relativePath = overrides.relativePath ?? `Season 01/Old ${token} ${resolution}.mkv`;
		await mkdir(dirname(libraryPath(relativePath)), { recursive: true });
		await writeFile(libraryPath(relativePath), 'old');
		await testDb.db.insert(episodeFiles).values({
			id: `old-${token}-${resolution}`,
			seriesId,
			seasonNumber: 1,
			episodeIds: episodeNumbers.map((episode) => episodeIds[episode - 1]),
			relativePath,
			sceneName: `Example.Show.S01${token}.${resolution}.WEB.x264-OLD`,
			size: 3,
			dateAdded: '2026-01-01T00:00:00.000Z',
			...overrides
		});
	}

	/** What the grab decision says about the pack, or one episode, for the library as it is. */
	const decide = (episodeNumber?: number, title = PACK, options = {}, indexerId?: string) =>
		grabService.preview({
			release: { title, indexerId, protocol: 'usenet', size: episodeIds.length * NEW_SIZE },
			target: episodeNumber
				? { type: 'episode', seriesId, episodeId: episodeIds[episodeNumber - 1] }
				: { type: 'season', seriesId, seasonNumber: 1, episodeIds },
			options: {
				force: false,
				skipBlocklist: false,
				allowSidegrade: false,
				isAutomatic: true,
				isUpgrade: true,
				grabReason: 'upgrade',
				...options
			}
		});

	async function download(names: string[]) {
		await mkdir(downloadDir, { recursive: true });
		for (const name of names) {
			await writeFile(join(downloadDir, `Example.Show.${name}.mkv`), 'new');
			await truncate(join(downloadDir, `Example.Show.${name}.mkv`), NEW_SIZE);
		}
	}

	/** Download the files and import them; grabbed for every episode unless told otherwise. */
	async function importPack(names: string[], overrides: QueueOverrides = {}) {
		await download(names);
		const id = overrides.id ?? randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: CLIENT_ID,
			downloadId: 'dl-1',
			title: PACK,
			protocol: 'usenet',
			status: 'importing',
			isAutomatic: true,
			grabReason: 'upgrade',
			outputPath: downloadDir,
			seriesId,
			seasonNumber: 1,
			episodeIds,
			...overrides
		});
		return runImport(id);
	}

	/**
	 * Offer releases one after the other, as the searches do, and import each one
	 * that is taken. Returns the titles that were downloaded.
	 */
	async function offer(
		releases: Array<{ title?: string; files: string[]; episode?: number; indexerId?: string }>
	) {
		const taken: string[] = [];
		for (const { title = PACK, files, episode, indexerId } of releases) {
			if (!(await decide(episode, title, {}, indexerId)).success) continue;
			taken.push(title);
			await importPack(files, {
				title,
				indexerId,
				downloadId: `dl-${taken.length}`,
				episodeIds: episode ? [episodeIds[episode - 1]] : episodeIds
			});
		}
		return taken;
	}

	/**
	 * The scheduled upgrade search, while the indexers have one release and nothing
	 * else. What it takes is imported before it goes on. Returns the episodes that
	 * each download was for.
	 */
	async function searchUpgrades(title: string, files: string[]) {
		const taken: string[][] = [];
		searchEnhanced.mockResolvedValue({
			releases: [
				createSearchRelease({
					title,
					protocol: 'usenet',
					infoHash: '',
					size: episodeIds.length * NEW_SIZE,
					parsed: { ...parseRelease(title) }
				})
			],
			indexerResults: []
		});
		const grab = vi.spyOn(grabService, 'grab').mockImplementation(async (request) => {
			const response = await grabService.preview(request);
			if (response.success && 'episodeIds' in request.target) {
				taken.push(request.target.episodeIds);
				await importPack(files, {
					title,
					indexerId: request.release.indexerId,
					downloadId: `search-${randomUUID()}`,
					episodeIds: request.target.episodeIds
				});
			}
			return response;
		});
		try {
			await new MonitoringSearchService().searchForUpgrades({
				cutoffUnmetOnly: false,
				ignoreCooldown: true
			});
		} finally {
			grab.mockRestore();
		}
		return taken;
	}

	async function runImport(id: string) {
		const load = async () =>
			(await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id)))[0];
		const worker = new ImportWorker({
			queueItemId: id,
			mediaType: 'episode',
			title: 'Example Show'
		});
		const result = await (
			ImportService.getInstance() as unknown as {
				importSeries: (
					queueItem: QueueRow,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{
					success: boolean;
					failureReason?: string;
					importedFiles: unknown[];
					failedFiles: Array<{ audioLoss?: unknown }>;
				}>;
			}
		).importSeries(await load(), worker, {}, true);
		await Promise.all(cleanupUsenetSource.mock.results.map((call) => call.value));
		await (getDownloadMonitor() as unknown as { lastResearch: Promise<void> }).lastResearch;
		return {
			result,
			row: await load(),
			log: worker.logs.map((entry) => entry.message),
			history: await testDb.db.select().from(downloadHistory),
			blocked: await testDb.db.select().from(blocklist)
		};
	}

	const filesOf = async (episodeNumber: number) =>
		(await testDb.db.select().from(episodeFiles)).filter((file) =>
			file.episodeIds?.includes(episodeIds[episodeNumber - 1])
		);

	async function expectKept(episodeNumber: number, resolution: string) {
		const files = await filesOf(episodeNumber);
		expect(files.map((file) => file.id)).toEqual([`old-E0${episodeNumber}-${resolution}`]);
		expect(await readFile(libraryPath(files[0].relativePath), 'utf8')).toBe('old');
	}

	async function expectFromPack(episodeNumber: number) {
		const files = await filesOf(episodeNumber);
		expect(files).toHaveLength(1);
		expect(files[0]).toMatchObject({ sceneName: PACK, size: NEW_SIZE });
		expect(await exists(libraryPath(files[0].relativePath))).toBe(true);
	}

	it('replaces only the files that the pack is better than', async () => {
		await seedShow(['480p', '480p', '480p', '2160p', '1080p']);
		expect((await decide()).success).toBe(true);

		const { result, row, history, blocked, log } = await importPack([
			'S01E01',
			'S01E02',
			'S01E03',
			'S01E04',
			'S01E05'
		]);

		for (const episode of [1, 2, 3]) await expectFromPack(episode);
		await expectKept(4, '2160p');
		await expectKept(5, '1080p');
		expect(result).toMatchObject({ success: true, failedFiles: [] });
		expect(result.importedFiles).toHaveLength(3);
		expect(log).toContain(
			'Left alone: Example.Show.S01E04.mkv - no upgrade for the library file:' +
				' it scores 1000 points more (2160p, the download 1080p)'
		);
		expect(row).toMatchObject({ status: 'imported', importFailed: false, errorMessage: null });
		expect(history).toHaveLength(1);
		expect(history[0]).toMatchObject({
			status: 'imported',
			statusReason:
				'2 of 5 files not imported: no upgrade for the library files of their episodes:' +
				' Example.Show.S01E04.mkv, Example.Show.S01E05.mkv'
		});
		expect(blocked).toHaveLength(0);
		expect(await exists(downloadDir)).toBe(false);

		// The search finds the same pack again: none of its files is a gain any more.
		const { success, decision } = await decide();
		expect(success).toBe(false);
		expect(decision.reason).toContain('Not enough episodes benefit (0/5 improved)');
	});

	it('leaves good files alone when the pack is taken for the missing episodes', async () => {
		await seedShow(['2160p', '1080p', null, null, null]);
		expect((await decide()).success).toBe(true);

		const { row, blocked } = await importPack(['S01E01', 'S01E02', 'S01E03', 'S01E04', 'S01E05']);

		expect(row.status).toBe('imported');
		await expectKept(1, '2160p');
		await expectKept(2, '1080p');
		for (const episode of [3, 4, 5]) await expectFromPack(episode);
		expect(blocked).toHaveLength(0);
		expect((await decide()).success).toBe(false);
	});

	it('compares with the default profile when the series has none', async () => {
		await testDb.db.update(scoringProfiles).set({ isDefault: true });
		await seedShow(['480p', '2160p'], { scoringProfileId: null });
		await importPack(['S01E01', 'S01E02']);
		await expectFromPack(1);
		await expectKept(2, '2160p');
	});

	/** The scores of the default profile here, with other rules. */
	async function seedProfile(id: string, rules: Partial<typeof scoringProfiles.$inferInsert>) {
		await testDb.db.insert(scoringProfiles).values({
			id,
			name: id,
			upgradesAllowed: true,
			minScore: 0,
			minScoreIncrement: 10,
			formatScores: { 'resolution-1080p': 1000, 'resolution-480p': 100 },
			...rules
		});
	}

	async function seedFormat(
		id: string,
		what: Partial<FormatCondition> & Pick<FormatCondition, 'type'>
	) {
		const condition: FormatCondition = { name: id, required: true, negate: false, ...what };
		await testDb.db
			.insert(customFormats)
			.values({ id, name: id, category: 'other', conditions: [condition], enabled: true });
		invalidateFormatCache();
	}

	it('keeps a file when the gain is smaller than the profile asks for', async () => {
		await seedProfile('large-steps', { minScoreIncrement: 950 });
		await seedShow(['480p', null, null], { scoringProfileId: 'large-steps' });
		expect((await decide()).decision.upgradeStats).toMatchObject({ improved: 0, newEpisodes: 2 });
		await importPack(['S01E01', 'S01E02', 'S01E03']);
		await expectKept(1, '480p');
		await expectFromPack(2);
	});

	it('names the language when the gain is not worth its loss', async () => {
		await seedFormat('format-de', { type: 'language', language: 'de' });
		await seedProfile('german-first', {
			formatScores: { 'resolution-1080p': 1000, 'resolution-480p': 100, 'format-de': 5000 }
		});
		await seedShow([null, null], { scoringProfileId: 'german-first' });
		await addLibraryFile([1], '480p', {
			sceneName: null,
			quality: { resolution: '480p' },
			mediaInfo: { audioLanguages: ['ger'] }
		});
		const { log } = await importPack(['S01E01', 'S01E02']);
		await expectKept(1, '480p');
		expect(log.join('\n')).toContain('does not outweigh the loss of German');
	});

	it('keeps a file when the profile does not allow the protocol of the download', async () => {
		await seedProfile('torrents', { allowedProtocols: ['torrent'] });
		await seedShow(['480p', null], { scoringProfileId: 'torrents' });
		await importPack(['S01E01', 'S01E02']);
		await expectKept(1, '480p');
		await expectFromPack(2);
	});

	it('control: a gain of just the least step is enough for a grab that allows a sidegrade', async () => {
		await seedProfile('exact-step', { minScoreIncrement: 900 });
		await seedShow(['480p'], { scoringProfileId: 'exact-step' });
		const single = 'Example.Show.S01E01.1080p.WEB.x264-NEW';
		for (const allowSidegrade of [false, true]) {
			expect((await decide(undefined, PACK, { allowSidegrade })).success).toBe(allowSidegrade);
			expect((await decide(1, single, { allowSidegrade })).success).toBe(allowSidegrade);
		}
	});

	it('keeps every file when the profile allows no upgrades', async () => {
		await seedProfile('no-upgrades', { upgradesAllowed: false });
		await seedShow(['480p', null], { scoringProfileId: 'no-upgrades' });
		const { row, log } = await importPack(['S01E01', 'S01E02'], { episodeIds: [episodeIds[1]] });
		expect(row.status).toBe('imported');
		await expectKept(1, '480p');
		await expectFromPack(2);
		expect(log.join('\n')).toContain('the quality profile allows no upgrades');
	});

	it('keeps a file of which the quality is not known, as the grab decision does', async () => {
		await seedShow([null, null, null]);
		await addLibraryFile([1], 'unknown', {
			sceneName: null,
			relativePath: 'Season 01/Old E01.mkv'
		});
		await writeFile(libraryPath('Season 01/Old E01.mkv'), 'old');
		expect((await decide()).decision.upgradeStats).toMatchObject({ downgraded: 1, newEpisodes: 2 });

		const { log } = await importPack(['S01E01', 'S01E02', 'S01E03']);

		await expectKept(1, 'unknown');
		await expectFromPack(2);
		expect(log.join('\n')).toContain('its name does not tell its quality');
	});

	describe('a download of which every file is left alone', () => {
		it('ends for good, and the release is not taken again', async () => {
			await seedShow(['2160p', '1080p']);

			const { result, row, history, blocked } = await importPack(['S01E01', 'S01E02']);

			await expectKept(1, '2160p');
			await expectKept(2, '1080p');
			expect(result).toMatchObject({ success: false, failureReason: 'not_upgrade' });
			const verdict =
				'Release has nothing that the library needs for the 2 requested episodes' +
				` (2 file(s) mapped to episodes already in the library)${SKIP}`;
			const reason =
				`${verdict}; 2 of 2 files not imported: no upgrade for the library files of their` +
				' episodes: Example.Show.S01E01.mkv, Example.Show.S01E02.mkv';
			// importFailed keeps the poll from taking the row up again.
			expect(row).toMatchObject({ status: 'failed', importFailed: true, errorMessage: reason });
			expect(history).toMatchObject([{ status: 'failed', statusReason: reason }]);
			expect(blocked).toMatchObject([{ title: PACK, reason: 'bad_release', message: verdict }]);
			expect(searchBulkEpisodes).not.toHaveBeenCalled();
			// The release did not fail, so it does not count towards the failure limit.
			const counts = await testDb.db.select().from(episodes);
			expect(counts.map((episode) => episode.consecutiveFailureCount)).toEqual([0, 0]);
			expect(await exists(join(downloadDir, 'Example.Show.S01E01.mkv'))).toBe(true);

			expect((await decide()).decision.rejectionType).toBe('blocklisted');
			await testDb.db.delete(blocklist);
			expect((await decide()).decision.rejectionType).toBe('not_upgrade');
		});

		it('is recorded and logged as a decision, not as an error', async () => {
			await seedShow(['2160p']);
			const { row } = await importPack(['S01E01']);
			await testDb.db
				.update(downloadQueue)
				.set({ status: 'completed', importFailed: false })
				.where(eq(downloadQueue.id, row.id));
			const fail = vi.spyOn(ImportWorker.prototype, 'fail');
			try {
				const result = await ImportService.getInstance().processImport(row.id);
				expect(fail).toHaveBeenCalledExactlyOnceWith(result.error, { expected: true });
				await vi.waitFor(async () =>
					expect(await testDb.db.select().from(importFailures)).toMatchObject([
						{ reason: 'not_upgrade', reasonDetail: result.error }
					])
				);
			} finally {
				fail.mockRestore();
			}
		});

		it('searches for the missing episodes that the pack did not have', async () => {
			await testDb.db
				.insert(monitoringSettings)
				.values({ key: 'import_recovery_enabled', value: 'true' });
			await seedShow(['2160p', null, null]);
			const missing = episodeIds.slice(1).toSorted();
			expect((await decide()).success).toBe(true);

			const { row, blocked } = await importPack(['S01E01']);

			await expectKept(1, '2160p');
			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(blocked).toHaveLength(1);
			expect(searchBulkEpisodes).toHaveBeenCalledExactlyOnceWith(
				expect.toSatisfy((ids: string[]) => ids.toSorted().join() === missing.join()),
				undefined,
				expect.objectContaining({ searchSource: 'automatic' })
			);
		});

		it('ends for good as well when the row names no episodes', async () => {
			await seedShow(['2160p']);
			const { row, blocked } = await importPack(['S01E01'], { episodeIds: null });
			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(blocked).toHaveLength(0);
			expect((await decide()).decision.rejectionType).toBe('not_upgrade');
		});
	});

	it('blocklists a pack that only brought episodes nobody asked for', async () => {
		await seedShow(['2160p', null]);
		const { row, blocked } = await importPack(['S01E01', 'S01E02'], {
			episodeIds: [episodeIds[0]]
		});
		await expectKept(1, '2160p');
		await expectFromPack(2);
		expect(row.status).toBe('imported');
		expect(blocked).toHaveLength(1);
		expect(blocked[0].message).toMatch(/^Release has nothing that the library needs for the 1 /);
	});

	describe('together with a file that is not imported for another reason', () => {
		const KEPT =
			'1 of 2 files not imported: no upgrade for the library files of their episodes:' +
			' Example.Show.S01E01.mkv';

		it('says both reasons when the other episode is not monitored', async () => {
			await seedShow(['2160p', '480p'], { unmonitored: [2] });
			const { result, row, blocked } = await importPack(['S01E01', 'S01E02']);
			await expectKept(1, '2160p');
			await expectKept(2, '480p');
			expect(result.failureReason).toBe('not_upgrade');
			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(row.errorMessage).toContain(
				`${KEPT}; 1 of 2 files not imported: their episodes are not monitored and already have` +
					' a file: Example.Show.S01E02.mkv. "Retry import" imports what is monitored by then'
			);
			expect(blocked).toHaveLength(1);
		});

		it('ends as held back when the library got a newer file for the other one', async () => {
			await seedShow(['2160p', null]);
			await addLibraryFile([2], '480p', { dateAdded: '2026-02-02T00:00:00.000Z' });
			const { row, blocked } = await importPack(['S01E01', 'S01E02'], {
				addedAt: '2026-02-01T00:00:00.000Z'
			});
			await expectKept(1, '2160p');
			await expectKept(2, '480p');
			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(row.errorMessage).toMatch(/^Not imported: this download no longer holds the place/);
			expect(row.errorMessage).toContain(`; ${KEPT}`);
			expect(blocked).toHaveLength(0);
		});

		it('stays open for another attempt when the other one is broken', async () => {
			await seedShow(['2160p', '480p']);
			extractMediaInfo.mockImplementation(async (path: string) =>
				path.includes('S01E02') ? null : { videoCodec: 'h264', width: 1920, height: 1080 }
			);
			const { row, blocked } = await importPack(['S01E01', 'S01E02']);
			await expectKept(1, '2160p');
			await expectKept(2, '480p');
			expect(row).toMatchObject({
				status: 'failed',
				importFailed: false,
				errorMessage: `Failed to import any episodes; ${KEPT}`
			});
			expect(blocked).toHaveLength(0);
		});
	});

	describe('a file of several episodes', () => {
		it('control: is imported when it is better than each file it replaces', async () => {
			await seedShow(['480p', '480p']);
			await importPack(['S01E01E02']);
			await expectFromPack(1);
			await expectFromPack(2);
		});

		it('is left alone when one of the files it would replace is better', async () => {
			await seedShow(['480p', '2160p']);
			await importPack(['S01E01E02']);
			await expectKept(1, '480p');
			await expectKept(2, '2160p');
		});

		it('control: is imported when it brings a monitored episode that has no file', async () => {
			await seedShow(['2160p', null]);
			await importPack(['S01E01E02']);
			await expectFromPack(1);
			await expectFromPack(2);
		});

		// Left out, it would be the only copy of the second episode, and the
		// download folder goes after the import.
		it('is imported when it brings an unmonitored episode that has no file', async () => {
			await seedShow(['2160p', null, '480p'], { unmonitored: [2] });
			await importPack(['S01E01E02', 'S01E03']);
			await expectFromPack(1);
			await expectFromPack(2);
			await expectFromPack(3);
			expect(await exists(downloadDir)).toBe(false);
		});

		// The row of the second episode has outlived its file: the pack has the only copy.
		it('is imported when it brings an unmonitored episode whose file is gone from the disk', async () => {
			await seedShow(['2160p', '2160p'], { unmonitored: [2] });
			await rm(libraryPath('Season 01/Old E02 2160p.mkv'));
			await importPack(['S01E01E02']);
			await expectFromPack(1);
			await expectFromPack(2);
		});

		it('control: in the library is replaced by better files for all of its episodes', async () => {
			await seedShow([null, null]);
			await addLibraryFile([1, 2], '480p');
			await importPack(['S01E01', 'S01E02']);
			await expectFromPack(1);
			await expectFromPack(2);
		});

		it('in the library stays while one of its episodes keeps another file', async () => {
			await seedShow([null, '2160p']);
			await addLibraryFile([1, 2], '480p');
			const { result } = await importPack(['S01E01', 'S01E02']);
			expect(result.importedFiles).toHaveLength(1);
			expect((await filesOf(2)).map((file) => file.id).sort()).toEqual([
				'old-E01E02-480p',
				'old-E02-2160p'
			]);
			expect(await exists(libraryPath('Season 01/Old E01E02 480p.mkv'))).toBe(true);
		});
	});

	describe('a file of several episodes that the library is better than in part', () => {
		it.each<[string, Array<string | null>, string[]]>([
			[
				'control: one half as good, two episodes not in the pack',
				['480p', '1080p', '480p', null, null],
				['S01E01E02', 'S01E03']
			],
			[
				'two files of three episodes, nothing missing',
				['480p', '480p', '2160p', '480p', '480p', '2160p', '480p'],
				['S01E01E02E03', 'S01E04E05E06', 'S01E07']
			],
			[
				'two files of two episodes, two episodes not in the pack',
				['480p', '2160p', '480p', '2160p', '480p', null, null],
				['S01E01E02', 'S01E03E04', 'S01E05']
			],
			[
				'two files of two episodes, one missing episode in the pack',
				['480p', '2160p', '480p', '2160p', null, null, null],
				['S01E01E02', 'S01E03E04', 'S01E05']
			],
			['one file of three episodes and nothing else', ['480p', '480p', '2160p'], ['S01E01E02E03']]
		])('has the pack downloaded only once: %s', async (_, plan, files) => {
			await seedShow(plan);
			const rounds = ['one', 'one', 'two', 'one'].map((indexerId) => ({ files, indexerId }));
			expect(await offer(rounds)).toEqual([PACK]);
			for (const [index, resolution] of plan.entries()) {
				if (resolution === '2160p') await expectKept(index + 1, '2160p');
			}
		});

		// The search pauses for a second after each episode.
		it('has the pack downloaded only once by the upgrade search', async () => {
			await seedShow(['480p', '2160p', null, null, null]);
			const files = ['S01E01E02', 'S01E03'];
			expect(await searchUpgrades(PACK, files)).toEqual([episodeIds]);
			await expectKept(1, '480p');
			await expectFromPack(3);
			expect(await searchUpgrades(PACK, files)).toEqual([]);
		}, 30_000);

		it('says that the release is not taken again', async () => {
			await seedShow(['480p', '2160p', '480p', null]);
			const { row, history, blocked } = await importPack(['S01E01E02', 'S01E03', 'S01E04']);
			expect(row).toMatchObject({ status: 'imported', importFailed: false });
			await expectKept(1, '480p');
			await expectFromPack(3);
			expect(blocked).toMatchObject([{ title: PACK, reason: 'bad_release' }]);
			const days = (Date.parse(blocked[0].expiresAt!) - Date.now()) / 86_400_000;
			expect(Math.round(days)).toBe(30);
			expect(history[0].statusReason).toMatch(
				/Example\.Show\.S01E01E02\.mkv - automatic searches will skip this release$/
			);
		});

		it('says so as well when another file of the pack is broken', async () => {
			await seedShow(['480p', '2160p', '480p', '480p']);
			extractMediaInfo.mockImplementation(async (path: string) =>
				path.includes('S01E04') ? null : { videoCodec: 'h264', width: 1920, height: 1080 }
			);
			const { row, blocked } = await importPack(['S01E01E02', 'S01E03', 'S01E04']);
			expect(row.status).toBe('imported');
			expect(blocked).toHaveLength(1);
		});

		it('says so as well when nothing was imported because of another file', async () => {
			await seedShow(['480p', '2160p', '480p']);
			extractMediaInfo.mockImplementation(async (path: string) =>
				path.includes('S01E03') ? null : { videoCodec: 'h264', width: 1920, height: 1080 }
			);
			const { row, blocked } = await importPack(['S01E01E02', 'S01E03']);
			expect(row.status).not.toBe('imported');
			expect(blocked).toHaveLength(1);
		});

		it('says so as well when the library got a newer file for another episode', async () => {
			await seedShow(['480p', '2160p', null]);
			await addLibraryFile([3], '480p', { dateAdded: '2026-02-02T00:00:00.000Z' });
			const { row, blocked } = await importPack(['S01E01E02', 'S01E03'], {
				addedAt: '2026-02-01T00:00:00.000Z'
			});
			expect(row.errorMessage).toMatch(/^Not imported: this download no longer holds the place/);
			expect(blocked).toHaveLength(1);
		});

		const german = { 'resolution-1080p': 1000, 'resolution-480p': 100, 'part-web': 100 };
		type MediaInfo = typeof episodeFiles.$inferInsert.mediaInfo;
		const probed = (language: string) => ({ audioLanguages: [language] }) as MediaInfo;
		it.each<
			[
				string,
				Partial<typeof scoringProfiles.$inferInsert>,
				string,
				Partial<typeof episodeFiles.$inferInsert>,
				string
			]
		>([
			[
				'has a higher resolution that scores the same',
				{ formatScores: { ...german, 'resolution-2160p': 1000 } },
				'2160p',
				{},
				'it has 2160p, the download only 1080p'
			],
			[
				'has a language that outweighs the higher resolution',
				{ formatScores: { ...german, 'part-de': 950 } },
				'480p',
				{ sceneName: null, mediaInfo: probed('ger') },
				'does not outweigh the loss of German'
			],
			[
				'may have a language that outweighs the higher resolution',
				{ formatScores: { ...german, 'part-de': 895 } },
				'480p',
				{ mediaInfo: probed('und') },
				'not replaced by a release without German'
			],
			[
				'was never probed, and the profile scores languages',
				{ formatScores: { ...german, 'part-de': 500 } },
				'1080p',
				{},
				'it is as good, and its audio languages are not known'
			],
			[
				'loses only by a score that came with an app update',
				{
					formatScores: { ...german, 'part-old': 50, 'part-new': 200 },
					acceptedFormatIds: ['part-new']
				},
				'1080p',
				{},
				'Only better because of format scores that came with an app update'
			]
		])('is left alone when the other file %s', async (name, rules, resolution, file, reason) => {
			await seedFormat('part-de', { type: 'language', language: 'de' });
			await seedFormat('part-web', { type: 'release_title', pattern: 'WEB' });
			await seedFormat('part-old', { type: 'release_title', pattern: 'OLD' });
			await seedFormat('part-new', { type: 'release_title', pattern: 'NEW' });
			await seedProfile(`part ${name}`, rules);
			await seedShow([null, null], { scoringProfileId: `part ${name}` });
			await addLibraryFile([1], '480p', { mediaInfo: probed('eng') });
			await addLibraryFile([2], resolution, { quality: { resolution }, ...file });
			const { log, blocked } = await importPack(['S01E01E02']);
			await expectKept(1, '480p');
			await expectKept(2, resolution);
			expect(log.join('\n')).toContain(reason);
			expect(blocked).toHaveLength(1);
		});

		it('control: does not blocklist a pack whose other files are only as good', async () => {
			await seedShow(['1080p', '1080p', '480p']);
			const { row, blocked } = await importPack(['S01E01E02', 'S01E03']);
			expect(row.status).toBe('imported');
			await expectKept(1, '1080p');
			expect(blocked).toHaveLength(0);
		});

		it('does not count the gain of an unmonitored episode', async () => {
			await seedShow(['1080p', '480p', '480p'], { unmonitored: [2] });
			const { row, blocked } = await importPack(['S01E01E02', 'S01E03']);
			expect(row.status).toBe('imported');
			await expectKept(1, '1080p');
			await expectKept(2, '480p');
			expect(blocked).toHaveLength(0);
			expect((await decide()).success).toBe(false);
		});
	});

	describe('a release of several episodes in one file', () => {
		const titled = (episodesOf: string, group = 'NEW') =>
			`Example.Show.${episodesOf}.1080p.WEB.x264-${group}`;
		/** Four offers for the first episode: two indexers and two more groups. */
		const fourOffers = (name: string) =>
			[
				[titled(name), 'one'],
				[titled(name), 'two'],
				[titled(name, 'TWO'), 'one'],
				[titled(name, 'THREE'), 'one']
			].map(([title, indexerId]) => ({ title, indexerId, files: [name], episode: 1 }));

		it.each([
			['S01E01E02', ['480p', '2160p']],
			['S01E01-E02', ['480p', '2160p']],
			['S01E01E02E03', ['480p', '480p', '2160p']]
		])('is not downloaded when another episode of it would lose: %s', async (name, plan) => {
			await seedShow(plan);
			expect(await offer(fourOffers(name))).toEqual([]);
			const { decision } = await decide(1, titled(name));
			expect(decision).toMatchObject({
				rejectionType: 'not_upgrade',
				upgradeStatus: 'rejected'
			});
			expect(decision.reason).toContain('it also has an episode for which the library is better');
			await expectKept(1, '480p');
		});

		it('is not downloaded by the upgrade search', async () => {
			await seedShow(['480p', '2160p']);
			expect(await searchUpgrades(titled('S01E01E02'), ['S01E01E02'])).toEqual([]);
			await expectKept(1, '480p');
		});

		it('control: is downloaded by the upgrade search when it is better for both', async () => {
			await seedShow(['480p', '480p']);
			expect(await searchUpgrades(titled('S01E01E02'), ['S01E01E02'])).toEqual([[episodeIds[0]]]);
			expect(await searchUpgrades(titled('S01E01E02'), ['S01E01E02'])).toEqual([]);
		});

		it('is not downloaded for the season either', async () => {
			await seedShow(['480p', '480p', '2160p']);
			const files = ['S01E01E02E03'];
			expect(await offer([{ title: titled(files[0]), files }])).toEqual([]);
		});

		it('control: is downloaded once when the other episode is as good', async () => {
			await seedShow(['480p', '1080p']);
			expect(await offer(fourOffers('S01E01E02'))).toEqual([titled('S01E01E02')]);
			for (const episode of [1, 2]) {
				const files = await filesOf(episode);
				expect(files.map((file) => file.sceneName)).toEqual([titled('S01E01E02')]);
			}
		});

		it('is not downloaded when the quality of the other episode is not known', async () => {
			await seedShow(['480p', null]);
			await addLibraryFile([2], 'unknown', {
				sceneName: null,
				relativePath: 'Season 01/Old E02.mkv'
			});
			expect(await offer(fourOffers('S01E01E02'))).toEqual([]);
			// The same file in a pack is judged alike.
			const { log } = await importPack(['S01E01E02']);
			await expectKept(1, '480p');
			await expectKept(2, 'unknown');
			expect(log.join('\n')).toContain('its name does not tell its quality');
		});

		it('is not downloaded when only an unmonitored episode of it is missing', async () => {
			await seedShow(['480p', '2160p', null], { unmonitored: [3] });
			expect(await offer(fourOffers('S01E01E02E03'))).toEqual([]);
		});

		it('control: is downloaded when it brings a missing episode', async () => {
			await seedShow(['480p', '2160p', null]);
			expect(await offer(fourOffers('S01E01E02E03'))).toEqual([titled('S01E01E02E03')]);
			expect(await filesOf(3)).toHaveLength(1);
		});

		it('control: a longer range is taken, and each of its files judged alone', async () => {
			await seedShow(['480p', '480p', '2160p', '480p']);
			const files = ['S01E01', 'S01E02', 'S01E03', 'S01E04'];
			for (const name of ['S01E01-E03', 'S01E01-E04', 'S01E01-S01E04']) {
				expect((await decide(1, titled(name))).success).toBe(true);
			}
			expect(await offer([{ title: titled('S01E01-E04'), files, episode: 1 }])).toHaveLength(1);
			await expectKept(3, '2160p');
			expect((await filesOf(4))[0].size).toBe(NEW_SIZE);
		});

		it('control: is taken when an unmonitored episode of it is missing and none would lose', async () => {
			await seedShow(['480p', null], { unmonitored: [2] });
			expect(await offer(fourOffers('S01E01E02'))).toEqual([titled('S01E01E02')]);
			expect((await filesOf(1))[0].size).toBe(NEW_SIZE);
		});

		it('control: is taken when the other episode has nothing but a streaming placeholder', async () => {
			await seedShow(['480p', null]);
			await addLibraryFile([2], '2160p', { isPlaceholder: true });
			expect((await decide(1, titled('S01E01E02'))).success).toBe(true);
		});

		it('control: is not compared with the same episode of another season', async () => {
			await seedShow(['480p', '480p']);
			const [first] = await testDb.db.select().from(episodes).limit(1);
			const id = randomUUID();
			await testDb.db
				.insert(episodes)
				.values({ ...first, id, tmdbId: null, seasonNumber: 2, episodeNumber: 2 });
			await addLibraryFile([2], '2160p', { episodeIds: [id], seasonNumber: 2 });
			expect((await decide(1, titled('S01E01E02'))).success).toBe(true);
		});

		const preview = async (protocol: 'torrent' | 'usenet' | 'streaming', options: object) => {
			// Profiles are cached by their id across tests.
			await seedProfile('any-protocol', {
				formatScores: { 'resolution-2160p': 2000, 'resolution-1080p': 1000 },
				allowedProtocols: ['torrent', 'usenet', 'streaming']
			});
			await seedShow(['2160p', '480p'], { scoringProfileId: 'any-protocol' });
			return grabService.preview({
				release: { title: titled('S01E01E02'), protocol, size: 2 * NEW_SIZE },
				target: { type: 'episode', seriesId, episodeId: episodeIds[1] },
				options: {
					force: false,
					skipBlocklist: false,
					allowSidegrade: false,
					isAutomatic: true,
					isUpgrade: true,
					grabReason: 'upgrade',
					...options
				}
			});
		};

		it.each([
			['a debrid download', 'torrent', { acquisitionProtocol: 'debrid' }],
			['a usenet stream', 'usenet', { streamUsenet: true }],
			['a stream', 'streaming', {}]
		] as const)(
			'control: is taken as %s, whose files are not compared',
			async (_, protocol, options) => {
				expect((await preview(protocol, options)).success).toBe(true);
			}
		);

		it.each([
			['a torrent', 'torrent', { acquisitionProtocol: 'torrent' }],
			['a torrent, where only usenet is streamed', 'torrent', { streamUsenet: true }],
			['a usenet download', 'usenet', {}]
		] as const)('is not taken as %s', async (_, protocol, options) => {
			const { success, decision } = await preview(protocol, options);
			expect(success).toBe(false);
			expect(decision.reason).toContain('it also has an episode for which the library is better');
		});

		it('control: is taken by a search that a person started', async () => {
			await seedShow(['480p', '2160p']);
			const { success } = await decide(1, titled('S01E01E02'), { grabReason: 'manual' });
			expect(success).toBe(true);
		});
	});

	describe('a release title without a resolution', () => {
		const BARE = 'Example.Show.S01.WEB.x264-NEW';
		const frame = (width: number, height: number) => ({ videoCodec: 'h264', width, height });

		async function expectReplaced(episodeNumber: number) {
			const files = await filesOf(episodeNumber);
			expect(files.map((file) => file.sceneName)).toEqual([BARE]);
			expect(files[0].size).toBe(NEW_SIZE);
		}

		it.each([
			['as the probe does', 3840, 2160],
			['whatever the probe says', 640, 480]
		])('control: goes by the name of the file, %s', async (_, width, height) => {
			await seedShow(['480p', null, null]);
			expect((await decide(undefined, BARE)).success).toBe(true);
			extractMediaInfo.mockResolvedValue(frame(width, height));
			const { row } = await importPack(['S01E01.2160p', 'S01E02.2160p', 'S01E03.2160p'], {
				title: BARE
			});
			expect(row.status).toBe('imported');
			await expectReplaced(1);
		});

		it.each([
			['2160p', 3840, 1600, '1080p'],
			['1080p', 1920, 800, '480p']
		])(
			'control: goes by the probe when the name tells nothing either: %s',
			async (_, width, height, old) => {
				await seedShow([old, null]);
				extractMediaInfo.mockResolvedValue(frame(width, height));
				await importPack(['S01E01', 'S01E02'], { title: BARE });
				await expectReplaced(1);
			}
		);

		it.each([
			['its name', 'S01E01.480p', 3840, 2160],
			['the probe', 'S01E01', 640, 480]
		])('keeps a better file when %s says so', async (_, name, width, height) => {
			await seedShow(['1080p', null]);
			extractMediaInfo.mockResolvedValue(frame(width, height));
			await importPack([name, 'S01E02'], { title: BARE });
			await expectKept(1, '1080p');
		});

		it('does not go by the made-up frame of a stream that was not probed', async () => {
			await seedShow(['480p', null]);
			extractMediaInfo.mockResolvedValue({ ...frame(1920, 1080), containerFormat: 'strm' });
			await importPack(['S01E01', 'S01E02'], { title: BARE });
			await expectKept(1, '480p');
		});

		it('control: takes nothing but the resolution from the file', async () => {
			await seedFormat('format-disc', { type: 'source', source: 'bluray' });
			await seedProfile('disc', {
				formatScores: { 'resolution-1080p': 1000, 'format-disc': 500 }
			});
			await seedShow(['1080p', null], { scoringProfileId: 'disc' });
			const title = 'Example.Show.S01.BluRay.x264-NEW';
			await importPack(['S01E01.1080p', 'S01E02.1080p'], { title });
			expect((await filesOf(1)).map((file) => file.sceneName)).toEqual([title]);
		});

		/** A download that the title makes a gain for its group, while its files are worse. */
		async function seedGroupBonus() {
			await seedFormat('format-new', { type: 'release_group', pattern: 'NEW' });
			await seedProfile('group-bonus', {
				preventDowngrades: false,
				formatScores: { 'resolution-1080p': 1000, 'resolution-480p': -5000, 'format-new': 2000 }
			});
			await seedShow(['1080p', '1080p', null], { scoringProfileId: 'group-bonus' });
			extractMediaInfo.mockResolvedValue(frame(640, 480));
		}

		it('is not downloaded again when only its title shows a gain', async () => {
			await seedGroupBonus();
			const files = ['S01E01.480p', 'S01E02.480p', 'S01E03.480p'];
			const release = { title: BARE, files };
			expect(await offer([release, release, release])).toEqual([BARE]);
			await expectKept(1, '1080p');
			await expectKept(2, '1080p');
			expect(await filesOf(3)).toHaveLength(1);
			expect(await testDb.db.select().from(blocklist)).toMatchObject([
				{ title: BARE, indexerId: null, reason: 'bad_release' }
			]);
		});

		it('writes no blocklist entry when its title shows no gain either', async () => {
			await seedGroupBonus();
			const { blocked } = await importPack(['S01E01.480p', 'S01E02.480p', 'S01E03.480p'], {
				title: 'Example.Show.S01.WEB.x264-OTHER'
			});
			await expectKept(1, '1080p');
			expect(blocked).toHaveLength(0);
		});

		it('control: does not take the file name over a resolution the title names', async () => {
			await seedShow(['720p', null]);
			extractMediaInfo.mockResolvedValue(frame(1920, 1080));
			await importPack(['S01E01.480p', 'S01E02.480p']);
			expect((await filesOf(1)).map((file) => file.sceneName)).toEqual([PACK]);
		});
	});

	it('imports a file when the one in the library is gone from the disk', async () => {
		await seedShow(['2160p', '2160p']);
		await rm(libraryPath('Season 01/Old E01 2160p.mkv'));
		const { row } = await importPack(['S01E01', 'S01E02']);
		expect(row.status).toBe('imported');
		await expectFromPack(1);
		await expectKept(2, '2160p');
	});

	// A share that is not mounted. The first file of the pack is in the folder by
	// the time the others are judged.
	it('keeps the files when the library folder is empty', async () => {
		await seedShow([null, '2160p', '2160p']);
		await rm(join(baseDir, 'tv'), { recursive: true });
		await mkdir(join(baseDir, 'tv'));
		const { result } = await importPack(['S01E01', 'S01E02', 'S01E03']);
		expect(result.importedFiles).toHaveLength(1);
		expect((await filesOf(2)).map((file) => file.id)).toEqual(['old-E02-2160p']);
		expect((await filesOf(3)).map((file) => file.id)).toEqual(['old-E03-2160p']);
	});

	// There a file of two episodes is judged by the rows it finds: imported for
	// the one without a row, it would cost the row of the file on the share.
	it('keeps the file of a row when the library folder is empty and another episode has none', async () => {
		await seedShow(['2160p', null], { unmonitored: [2] });
		await rm(join(baseDir, 'tv'), { recursive: true });
		await mkdir(join(baseDir, 'tv'));
		const { result } = await importPack(['S01E01E02']);
		expect(result.importedFiles).toHaveLength(0);
		expect((await filesOf(1)).map((file) => file.id)).toEqual(['old-E01-2160p']);
		expect(await filesOf(2)).toHaveLength(0);
	});

	it('control: keeps a file that has another size than the library recorded', async () => {
		await seedShow(['2160p', '480p']);
		await writeFile(libraryPath('Season 01/Old E01 2160p.mkv'), 'a longer old file');
		await importPack(['S01E01', 'S01E02']);
		expect((await filesOf(1)).map((file) => file.id)).toEqual(['old-E01-2160p']);
		await expectFromPack(2);
	});

	describe('the log names the rule that kept the file', () => {
		const formatScores = { 'resolution-1080p': 1000, 'resolution-480p': 100 };
		it.each<[string, Partial<typeof scoringProfiles.$inferInsert>, string, string]>([
			[
				'step',
				{ minScoreIncrement: 950 },
				'480p',
				'the download gains 900 points, and the profile asks for more than 950'
			],
			[
				'protocol',
				{ allowedProtocols: ['torrent'] },
				'480p',
				'the quality profile does not allow the protocol of the download'
			],
			[
				'minimum',
				{ minScore: 1500 },
				'480p',
				'the download scores 1000, below the minimum of 1500'
			],
			[
				'ban',
				{ formatScores: { ...formatScores, 'log-ban': -1_000_000 } },
				'480p',
				'the quality profile bans the download'
			],
			[
				'resolution',
				{ preventDowngrades: true, formatScores: { 'resolution-1080p': 1000 } },
				'2160p',
				'it has 2160p, the download only 1080p'
			]
		])('%s', async (name, rules, resolution, reason) => {
			await seedFormat('log-ban', { type: 'release_title', pattern: 'NEW' });
			await seedProfile(`log-${name}`, rules);
			await seedShow([resolution], { scoringProfileId: `log-${name}` });
			const { log } = await importPack(['S01E01']);
			await expectKept(1, resolution);
			expect(log).toContain(
				`Left alone: Example.Show.S01E01.mkv - no upgrade for the library file: ${reason}`
			);
		});

		it('name, when it tells nothing but the resolution', async () => {
			await seedFormat('log-source', { type: 'release_title', pattern: 'WEB' });
			await seedProfile('log-name', { formatScores: { ...formatScores, 'log-source': 50 } });
			await seedShow([null], { scoringProfileId: 'log-name' });
			await addLibraryFile([1], '1080p', { sceneName: null });
			const { log } = await importPack(['S01E01']);
			await expectKept(1, '1080p');
			expect(log.join('\n')).toContain(
				'its name tells only that it has 1080p, and the download has no more'
			);
		});

		it('group, when the one of the library file is not known', async () => {
			await seedFormat('log-group', { type: 'release_group', pattern: 'NEW' });
			await seedProfile('log-group', {});
			await seedShow([null], { scoringProfileId: 'log-group' });
			await addLibraryFile([1], '1080p', { sceneName: 'Example.Show.S01E01.1080p.WEB.x264' });
			const { log } = await importPack(['S01E01']);
			await expectKept(1, '1080p');
			expect(log.join('\n')).toContain('no upgrade for the library file: it is as good');
		});
	});

	describe('an episode with two library files', () => {
		it('keeps both when one is better, and neither a pack nor an episode is taken', async () => {
			await seedShow(['480p']);
			await addLibraryFile([1], '2160p');
			expect((await decide()).decision.rejectionType).toBe('not_upgrade');
			const single = 'Example.Show.S01E01.1080p.WEB.x264-NEW';
			expect((await decide(1, single)).decision.rejectionType).toBe('not_upgrade');

			await importPack(['S01E01']);

			expect((await filesOf(1)).map((file) => file.id).sort()).toEqual([
				'old-E01-2160p',
				'old-E01-480p'
			]);
		});

		it.each([
			['marked as one', { isPlaceholder: true }],
			['known by its name', { relativePath: 'Season 01/Old E01 2160p.strm' }]
		])('is judged by the real one next to a streaming placeholder %s', async (_, placeholder) => {
			await seedShow(['480p']);
			await addLibraryFile([1], '2160p', placeholder);
			const single = 'Example.Show.S01E01.1080p.WEB.x264-NEW';
			expect((await decide()).success).toBe(true);
			expect((await decide(1, single)).success).toBe(true);
			await importPack(['S01E01']);
			await expectFromPack(1);
		});
	});

	it('control: replaces a streaming placeholder whatever quality it stands for', async () => {
		await seedShow([null]);
		await addLibraryFile([1], '2160p', { isPlaceholder: true });
		await importPack(['S01E01']);
		await expectFromPack(1);
	});

	it('control: compares with a streaming placeholder when the episode has nothing else', async () => {
		await seedShow([null]);
		await addLibraryFile([1], '480p', { isPlaceholder: true });
		expect((await decide()).success).toBe(true);
		expect((await decide(1, 'Example.Show.S01E01.480p.WEB.x264-NEW')).success).toBe(false);
	});

	// The second episode makes the pack more than a copy of what the library has.
	it('control: finishes when the library has this very file already, and retires the old one', async () => {
		await seedShow(['480p', null]);
		await addLibraryFile([1], '1080p', { size: NEW_SIZE, infoHash: 'same', sceneName: PACK });
		await truncate(libraryPath('Season 01/Old E01 1080p.mkv'), NEW_SIZE);
		const { row, blocked } = await importPack(['S01E01', 'S01E02'], { infoHash: 'same' });
		expect(row.status).toBe('imported');
		expect(blocked).toHaveLength(0);
		expect((await filesOf(1)).map((file) => file.id)).toEqual(['old-E01-1080p']);
		await expectFromPack(2);
	});

	it('control: finishes when the library has nothing but this very file', async () => {
		await seedShow([null]);
		await addLibraryFile([1], '1080p', { size: NEW_SIZE, infoHash: 'same', sceneName: PACK });
		await truncate(libraryPath('Season 01/Old E01 1080p.mkv'), NEW_SIZE);
		const { row } = await importPack(['S01E01'], { infoHash: 'same' });
		expect(row.status).toBe('imported');
		expect(await filesOf(1)).toHaveLength(1);
	});

	it.each([
		['of one episode', ['480p'], 'S01E01', '480p'],
		['with a missing episode', ['2160p', null], 'S01E01E02', '2160p']
	])('control: a second attempt replaces an interrupted copy %s', async (_, plan, name, old) => {
		await seedShow(plan);
		const { row } = await importPack([name], { addedAt: '2026-02-01T00:00:00.000Z' });
		// A library scan listed the half-written file, and the old one is still there.
		const [{ relativePath }] = await filesOf(1);
		await truncate(libraryPath(relativePath), 3);
		await testDb.db.update(episodeFiles).set({ id: 'half-written', size: 3, sceneName: null });
		await testDb.db.delete(downloadHistory);
		await testDb.db
			.update(downloadQueue)
			.set({ status: 'importing', importedAt: null, importAttempts: 1 })
			.where(eq(downloadQueue.id, row.id));
		await addLibraryFile([1], old);
		await download([name]);

		const second = await runImport(row.id);

		expect(second.row.status).toBe('imported');
		for (const index of plan.keys()) await expectFromPack(index + 1);
	});

	it('control: does not take a file of the same download for one that the library had', async () => {
		await seedShow([null]);
		// Told apart by the probe, or the second would count as the first once more.
		extractMediaInfo.mockImplementation(async (path: string) => ({
			videoCodec: path.includes('PROPER') ? 'hevc' : 'h264',
			width: 1920,
			height: 1080
		}));
		const { result } = await importPack(['S01E01', 'S01E01.PROPER']);
		expect(result.importedFiles).toHaveLength(2);
	});

	describe('a wanted audio language', () => {
		const GERMAN_PACK = 'Example.Show.S01.German.1080p.WEB-DL.DDP5.1.x264-NEW';
		const audio = (language: string) => ({
			videoCodec: 'h264',
			width: 1920,
			height: 1080,
			audioLanguages: [language],
			streams: {
				container: 'mkv',
				video: null,
				audio: [{ index: 1, codec: 'eac3', language, channels: 6, default: true, forced: false }],
				subtitle: []
			}
		});

		/** An English file of the same quality as the German pack, and a missing episode. */
		async function seedEnglish(size = NEW_SIZE, scoringProfileId = 'profile', count = 2) {
			await testDb.db.insert(languageProfiles).values({
				id: 'german',
				name: 'German',
				audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
				subtitles: [],
				cutoffRank: null,
				minimumScore: 70,
				upgradesAllowed: true
			});
			await testDb.db
				.insert(languageSettings)
				.values({ id: 'singleton', defaultProfileId: 'german' });
			await seedShow(Array(count).fill(null), { scoringProfileId });
			await addLibraryFile([1], '1080p', {
				sceneName: 'Example.Show.S01E01.1080p.WEB-DL.DDP5.1.x264-OLD',
				size,
				mediaInfo: audio('eng') as typeof episodeFiles.$inferInsert.mediaInfo
			});
		}

		const probedEnglish = (width: number, height: number) =>
			extractMediaInfo.mockResolvedValue({ ...audio('eng'), width, height, videoBitDepth: 8 });

		/** Another library file for the first episode. */
		const addSecond = (resolution: string, language: string, overrides = {}) =>
			addLibraryFile([1], resolution, {
				sceneName: `Example.Show.S01E01.${resolution}.WEB-DL.DDP5.1.x264-OLD`,
				size: NEW_SIZE,
				mediaInfo: audio(language) as typeof episodeFiles.$inferInsert.mediaInfo,
				...overrides
			});
		const GERMAN_SINGLE = 'Example.Show.S01E01.German.1080p.WEB-DL.DDP5.1.x264-NEW';

		it('control: makes a file of equal quality better when it is proven', async () => {
			await seedEnglish();
			expect((await decide(undefined, GERMAN_PACK)).success).toBe(true);
			extractMediaInfo.mockResolvedValue(audio('ger'));
			await importPack(['S01E01', 'S01E02'], { title: GERMAN_PACK });
			const files = await filesOf(1);
			expect(files.map((file) => file.mediaInfo?.audioLanguages)).toEqual([['ger']]);
		});

		it('is no reason to replace the file when the title only claims it', async () => {
			await seedEnglish();
			extractMediaInfo.mockResolvedValue(audio('eng'));
			const { result } = await importPack(['S01E01', 'S01E02'], { title: GERMAN_PACK });
			await expectKept(1, '1080p');
			expect(result.failedFiles).toMatchObject([{ audioLoss: { unproven: ['de'] } }]);
		});

		it('still has to be proven when the download is also much shorter', async () => {
			await seedEnglish();
			const long = { ...audio('eng'), runtime: 44 * 60 };
			await testDb.db
				.update(episodeFiles)
				.set({ mediaInfo: long as typeof episodeFiles.$inferInsert.mediaInfo });
			const untagged = audio('eng');
			extractMediaInfo.mockResolvedValue({
				...untagged,
				audioLanguages: [],
				runtime: 22 * 60,
				streams: {
					...untagged.streams,
					audio: [{ ...untagged.streams.audio[0], language: undefined }]
				}
			});
			const { result, history, blocked } = await importPack(['S01E01', 'S01E02'], {
				title: GERMAN_PACK
			});
			await expectKept(1, '1080p');
			expect(result.failedFiles).toMatchObject([{ audioLoss: { unproven: ['de'] } }]);
			expect(await exists(join(downloadDir, 'Example.Show.S01E01.mkv'))).toBe(true);
			expect(history).toMatchObject([
				{
					statusReason:
						'1 of 2 files not imported: the file has no proven German audio;' +
						` the existing file with its audio was kept${SKIP}; download folder kept: ${downloadDir}`
				}
			]);
			expect(blocked).toMatchObject([{ title: GERMAN_PACK, reason: 'import_failed' }]);
		});

		it('has to be proven when the file is a gain only by what the title does not claim', async () => {
			await seedEnglish();
			probedEnglish(1920, 1080);
			const title = 'Example.Show.S01.German.2160p.WEB-DL.DDP5.1.x264-NEW';
			const { result } = await importPack(['S01E01', 'S01E02'], { title });
			expect(await filesOf(1)).toHaveLength(1);
			expect(result.failedFiles).toMatchObject([{ audioLoss: { unproven: ['de'] } }]);
		});

		it('still has to be proven when only the title needs it for the gain', async () => {
			// The quality filter keeps a profile by its id from one test to the next.
			const scoringProfileId = `hdr-penalty-${randomUUID()}`;
			await seedFormat('format-new', { type: 'release_group', pattern: 'NEW' });
			await seedProfile(scoringProfileId, {
				formatScores: { 'resolution-1080p': 1000, 'format-new': 50, 'hdr-hdr10': -50 }
			});
			await seedEnglish(NEW_SIZE, scoringProfileId);
			probedEnglish(1920, 1080);
			const title = 'Example.Show.S01.German.1080p.WEB-DL.DDP5.1.HDR10.x264-NEW';
			const { result } = await importPack(['S01E01', 'S01E02'], { title });
			await expectKept(1, '1080p');
			expect(result.failedFiles).toMatchObject([{ audioLoss: { unproven: ['de'] } }]);
		});

		const eitherWay = (...pair: [string, string]) => [pair, [...pair].reverse()];

		it.each(eitherWay('480p', '1080p'))(
			'has to be proven for each file that is no worse without it (%s, %s)',
			async (...files) => {
				await seedEnglish();
				await testDb.db.delete(episodeFiles);
				for (const [index, resolution] of files.entries()) {
					// The library is read in the order of the paths.
					await addSecond(resolution, 'eng', { relativePath: `Season 01/${index} Old E01.mkv` });
				}
				extractMediaInfo.mockResolvedValue(audio('eng'));
				const { result } = await importPack(['S01E01', 'S01E02'], { title: GERMAN_PACK });
				expect(await filesOf(1)).toHaveLength(2);
				expect(result.failedFiles).toMatchObject([{ audioLoss: { unproven: ['de'] } }]);
			}
		);

		it('control: need not be proven for a file that is better anyway', async () => {
			await seedEnglish();
			await testDb.db.delete(episodeFiles);
			await addSecond('480p', 'eng');
			extractMediaInfo.mockResolvedValue(audio('eng'));
			const { result } = await importPack(['S01E01', 'S01E02'], { title: GERMAN_PACK });
			expect(result.failedFiles).toHaveLength(0);
			expect((await filesOf(1)).map((file) => file.id)).not.toContain('old-E01-480p');
		});

		it('control: need not be proven when another episode of the file is better anyway', async () => {
			await seedEnglish(10);
			await addLibraryFile([2], '480p', {
				mediaInfo: audio('eng') as typeof episodeFiles.$inferInsert.mediaInfo
			});
			extractMediaInfo.mockResolvedValue(audio('eng'));
			const { result } = await importPack(['S01E01E02'], { title: GERMAN_PACK });
			expect(result).toMatchObject({ success: true, failedFiles: [] });
		});

		it.each(eitherWay('1080p', '2160p'))(
			'does not make up for a better file next to the one without it (%s, %s)',
			async (...files) => {
				await seedEnglish();
				await testDb.db.delete(episodeFiles);
				for (const [index, resolution] of files.entries()) {
					// The library is read in the order of the paths.
					await addSecond(resolution, 'eng', { relativePath: `Season 01/${index} Old E01.mkv` });
				}
				expect((await decide(undefined, GERMAN_PACK)).success).toBe(false);
				expect((await decide(1, GERMAN_SINGLE)).success).toBe(false);
				extractMediaInfo.mockResolvedValue(audio('ger'));
				await importPack(['S01E01', 'S01E02'], { title: GERMAN_PACK });
				expect(await filesOf(1)).toHaveLength(2);
			}
		);

		it('is no reason to take a pack when one of the files has it', async () => {
			await seedEnglish();
			await addSecond('480p', 'ger');
			expect((await decide(undefined, GERMAN_PACK)).success).toBe(false);
		});

		it('control: is no reason to take a pack when one of the files without it scores better', async () => {
			await seedFormat('format-old', { type: 'release_title', pattern: 'OLD2' });
			await seedProfile('group-first', {
				formatScores: { 'resolution-1080p': 1000, 'format-old': 500 }
			});
			await seedEnglish(NEW_SIZE, 'group-first', 3);
			const addThird = (group: string) =>
				addLibraryFile([3], '1080p', {
					sceneName: `Example.Show.S01E03.1080p.WEB-DL.DDP5.1.x264-${group}`,
					size: NEW_SIZE,
					mediaInfo: audio('eng') as typeof episodeFiles.$inferInsert.mediaInfo
				});
			await addThird('OLD');
			expect((await decide(undefined, GERMAN_PACK)).success).toBe(true);
			await testDb.db.delete(episodeFiles).where(eq(episodeFiles.id, 'old-E03-1080p'));
			await addThird('OLD2');
			expect((await decide(undefined, GERMAN_PACK)).success).toBe(false);
		});

		it('is a reason to take an episode that also has a streaming placeholder', async () => {
			await seedEnglish();
			await addSecond('2160p', 'eng', { isPlaceholder: true });
			expect((await decide(1, GERMAN_SINGLE)).success).toBe(true);
		});

		it('does not make up for a file of less than half the size for each episode', async () => {
			await seedEnglish();
			await testDb.db.delete(episodeFiles);
			for (const episode of [1, 2]) {
				await addLibraryFile([episode], '1080p', {
					sceneName: `Example.Show.S01E0${episode}.1080p.WEB-DL.DDP5.1.x264-OLD`,
					size: 1.5 * NEW_SIZE,
					mediaInfo: audio('eng') as typeof episodeFiles.$inferInsert.mediaInfo
				});
			}
			extractMediaInfo.mockResolvedValue(audio('ger'));
			await importPack(['S01E01E02'], { title: GERMAN_PACK });
			await expectKept(1, '1080p');
			await expectKept(2, '1080p');
		});

		it.each([
			['ger', 0],
			['eng', 1]
		])(
			'of a file that is left alone counts for the claim of the title: %s',
			async (kept, entries) => {
				await seedEnglish();
				await testDb.db.delete(episodeFiles);
				await addSecond('2160p', 'eng');
				extractMediaInfo.mockImplementation(async (path: string) =>
					audio(path.includes('S01E01') ? kept : 'eng')
				);
				const { row, blocked } = await importPack(['S01E01', 'S01E02'], { title: GERMAN_PACK });
				await expectKept(1, '2160p');
				expect(row.status).toBe('imported');
				expect(blocked).toHaveLength(entries);
			}
		);

		it('blocklists a pack taken for it, with a gain that is kept, without an end', async () => {
			await seedEnglish(NEW_SIZE, 'profile', 3);
			await addLibraryFile([2], '2160p', {
				mediaInfo: audio('eng') as typeof episodeFiles.$inferInsert.mediaInfo
			});
			await addLibraryFile([3], '1080p', {
				size: NEW_SIZE,
				mediaInfo: audio('eng') as typeof episodeFiles.$inferInsert.mediaInfo
			});
			await testDb.db
				.update(episodes)
				.set({ monitored: false })
				.where(eq(episodes.id, episodeIds[1]));
			const id = randomUUID();
			// Only the hand-over to the download client is left out.
			const route = vi
				.spyOn(
					grabService as unknown as { routeByProtocol: () => Promise<unknown> },
					'routeByProtocol'
				)
				.mockResolvedValue({
					success: true,
					queueId: id,
					clientId: CLIENT_ID,
					clientName: 'client'
				});
			try {
				const { success } = await grabService.grab({
					release: { title: GERMAN_PACK, protocol: 'usenet', size: 3 * NEW_SIZE },
					target: { type: 'season', seriesId, seasonNumber: 1, episodeIds },
					options: {
						isAutomatic: true,
						isUpgrade: true,
						skipBlocklist: false,
						allowSidegrade: false,
						force: false
					}
				});
				expect(success).toBe(true);
			} finally {
				route.mockRestore();
			}
			extractMediaInfo.mockResolvedValue(audio('ger'));
			const { blocked } = await importPack(['S01E01E02', 'S01E03'], { id, title: GERMAN_PACK });
			await expectKept(2, '2160p');
			expect(blocked).toMatchObject([{ indexerId: null, reason: 'bad_release', expiresAt: null }]);
		});

		it('control: that would be lost is named first, also when the file is no better', async () => {
			await seedEnglish();
			await testDb.db.delete(episodeFiles);
			await addSecond('2160p', 'ger');
			extractMediaInfo.mockResolvedValue(audio('eng'));
			const { result } = await importPack(['S01E01', 'S01E02']);
			await expectKept(1, '2160p');
			expect(result.failedFiles).toMatchObject([{ audioLoss: { lost: ['de'] } }]);
		});

		it('does not make up for a file of less than half the size', async () => {
			await seedEnglish(3 * NEW_SIZE);
			extractMediaInfo.mockResolvedValue(audio('ger'));
			const { result } = await importPack(['S01E01', 'S01E02'], { title: GERMAN_PACK });
			await expectKept(1, '1080p');
			expect(result.failedFiles).toHaveLength(0);
		});
	});

	describe('which downloads', () => {
		it.each<[string, QueueOverrides]>([
			['for a missing episode', { grabReason: 'missing' }],
			['pushed by another app', { grabReason: 'arr_push' }],
			['from before the reason was recorded', { grabReason: null }]
		])('leaves a better file alone when the pack was taken automatically %s', async (_, queue) => {
			await seedShow(['2160p', '480p']);
			await importPack(['S01E01', 'S01E02'], queue);
			await expectKept(1, '2160p');
			await expectFromPack(2);
		});

		it.each([
			[true, 'control: replaces every file with a grab that was told to skip the upgrade check'],
			[false, 'leaves a better file alone when the same grab was not told so']
		])('(forced: %s) %s', async (force) => {
			await seedShow(['2160p', '480p', '480p']);
			const id = randomUUID();
			// Only the hand-over to the download client is left out.
			const route = vi
				.spyOn(
					grabService as unknown as { routeByProtocol: () => Promise<unknown> },
					'routeByProtocol'
				)
				.mockResolvedValue({
					success: true,
					queueId: id,
					clientId: CLIENT_ID,
					clientName: 'client'
				});
			try {
				const { success } = await grabService.grab({
					release: { title: PACK, protocol: 'usenet', size: 3 * NEW_SIZE },
					target: { type: 'season', seriesId, seasonNumber: 1, episodeIds },
					options: {
						isAutomatic: true,
						isUpgrade: true,
						skipBlocklist: false,
						allowSidegrade: false,
						force
					}
				});
				expect(success).toBe(true);
			} finally {
				route.mockRestore();
			}
			await importPack(['S01E01', 'S01E02', 'S01E03'], { id });
			if (force) await expectFromPack(1);
			else await expectKept(1, '2160p');
			await expectFromPack(2);
		});

		it.each<[string, QueueOverrides]>([
			['picked by hand', { isAutomatic: false, grabReason: null }],
			['found by a search the user started', { isAutomatic: true, grabReason: 'manual' }]
		])('control: replaces every file with a pack %s', async (_, queue) => {
			await seedShow(['2160p', '1080p']);
			const { row } = await importPack(['S01E01', 'S01E02'], queue);
			expect(row.status).toBe('imported');
			await expectFromPack(1);
			await expectFromPack(2);
		});

		it('control: imports an episode that has no file', async () => {
			await seedShow([null]);
			const { row } = await importPack(['S01E01'], { grabReason: 'missing' });
			expect(row).toMatchObject({ status: 'imported', errorMessage: null });
			await expectFromPack(1);
		});

		it('control: imports a better file for a single episode', async () => {
			await seedShow(['480p']);
			const title = 'Example.Show.S01E01.1080p.WEB.x264-NEW';
			expect((await decide(1, title)).success).toBe(true);
			const { row, history } = await importPack(['S01E01'], { title });
			expect(row).toMatchObject({ status: 'imported', errorMessage: null });
			expect(history).toMatchObject([{ status: 'imported', statusReason: null }]);
			const files = await filesOf(1);
			expect(files).toHaveLength(1);
			expect(files[0]).toMatchObject({ sceneName: title, size: NEW_SIZE });
			expect(await exists(libraryPath('Season 01/Old E01 480p.mkv'))).toBe(false);
		});
	});

	describe('a title that claims more than the probe finds in the file', () => {
		const titled = (tags: string) => `Example.Show.S01.${tags}-NEW`;
		const FILES = ['S01E01', 'S01E02'];
		type MediaInfo = NonNullable<typeof episodeFiles.$inferSelect.mediaInfo>;

		const probed = (video: Partial<MediaInfo>) =>
			extractMediaInfo.mockResolvedValue({
				videoCodec: 'H.264',
				width: 1920,
				height: 1080,
				videoBitDepth: 8,
				...video
			});

		/** One library file for the first episode, none for the second. */
		async function seedMeasured(
			resolution: string,
			formatScores: Record<string, number> = {},
			library: Partial<typeof episodeFiles.$inferInsert> = {}
		) {
			// The quality filter keeps a profile by its id from one test to the next.
			const scoringProfileId = `measured-${randomUUID()}`;
			await seedProfile(scoringProfileId, {
				formatScores: {
					'resolution-2160p': 2000,
					'resolution-1080p': 1000,
					'resolution-720p': 500,
					'resolution-480p': 100,
					...formatScores
				}
			});
			await seedShow([null, null], { scoringProfileId });
			await addLibraryFile([1], resolution, library);
			await testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, episodeIds[0]));
		}

		async function expectTaken(title: string) {
			const { row, log } = await importPack(FILES, { title });
			expect(row.status).toBe('imported');
			expect((await filesOf(1)).map((file) => file.sceneName)).toEqual([title]);
			return log;
		}

		async function expectLeft(title: string, resolution: string) {
			const { row, log } = await importPack(FILES, { title });
			expect(row.status).toBe('imported');
			await expectKept(1, resolution);
			expect(await filesOf(2)).toHaveLength(1);
			return log.join('\n');
		}

		it.each([
			['1080p', 1280, 720, '720p'],
			['2160p', 1920, 800, '1080p'],
			['720p', 640, 352, '480p']
		])('keeps the file when a %s title holds %ix%i', async (claim, width, height, old) => {
			await seedMeasured(old);
			probed({ width, height });
			const log = await expectLeft(titled(`${claim}.WEB.x264`), old);
			expect(log).toContain(`(the file is ${width}x${height} where the title says ${claim})`);
		});

		it('says what was measured also where the title alone would keep the file', async () => {
			await seedMeasured('2160p');
			probed({ width: 1280, height: 720 });
			const log = await expectLeft(titled('1080p.WEB.x264'), '2160p');
			expect(log).toContain(
				'it scores 1500 points more (2160p, the download 720p)' +
					' (the file is 1280x720 where the title says 1080p)'
			);
		});

		it.each([
			['a cropped wide frame', '1080p', 1916, 800, '720p'],
			['a cropped 4:3 frame', '1080p', 1440, 1040, '720p'],
			['a frame cropped on both sides', '1080p', 1728, 1036, '720p'],
			['an anamorphic frame', '1080p', 1440, 1080, '720p'],
			['a cropped 2160p frame', '2160p', 3840, 1600, '1080p'],
			['a cropped 4:3 720p frame', '720p', 960, 720, '480p']
		])('control: takes %s for what the title says', async (_, claim, width, height, old) => {
			await seedMeasured(old);
			probed({ width, height });
			await expectTaken(titled(`${claim}.WEB.x264`));
		});

		it('control: counts a frame below 480p as 480p, not as unknown', async () => {
			await seedMeasured('720p', { 'resolution-720p': 0 });
			probed({ width: 624, height: 352 });
			await expectTaken(titled('480p.WEB.x264'));
		});

		it('control: finds nothing short in a small frame under a 480p title', async () => {
			await seedMeasured('480p');
			probed({ width: 480, height: 272 });
			const log = await expectLeft(titled('480p.WEB.x264'), '480p');
			expect(log).not.toContain('the file is');
		});

		it('control: gives a frame below 480p the score of 480p', async () => {
			await seedFormat('format-claim', { type: 'codec', codec: 'h264' });
			await seedMeasured(
				'720p',
				{ 'format-claim': 450 },
				{ sceneName: 'Example.Show.S01E01.720p.WEB-DL.DDP5.1-OLD' }
			);
			probed({ width: 624, height: 352 });
			await expectTaken(titled('720p.WEB.x264'));
		});

		it('keeps the file when only the probe would make the download better', async () => {
			await seedMeasured('720p', { 'codec-x265': -5000 });
			probed({});
			await expectLeft(titled('1080p.WEB.x265'), '720p');
		});

		it('control: does not go by a frame that is larger than the title says', async () => {
			await seedMeasured('720p', { 'resolution-2160p': -5000 });
			probed({ width: 3840, height: 2160 });
			await expectTaken(titled('1080p.WEB.x264'));
		});

		it.each<[string, Partial<MediaInfo>]>([
			['was not probed', { width: undefined, height: undefined }],
			['has only one dimension', { width: 1280, height: undefined }],
			['is a stream that was not probed', { containerFormat: 'strm', width: 1280, height: 720 }]
		])('control: goes by the title when the file %s', async (_, video) => {
			await seedMeasured('720p');
			probed(video);
			await expectTaken(titled('1080p.WEB.x264'));
		});

		const scoreClaim = async (what: Parameters<typeof seedFormat>[1]) => {
			await seedFormat('format-claim', what);
			return { 'format-claim': 500 };
		};

		it.each([
			['x265', 'h265', 'H.264'],
			['x265', 'h265', 'AV1'],
			['x265', 'h265', 'VP9'],
			['x265', 'h265', 'VC-1'],
			['x265', 'h265', 'MPEG-2'],
			['x264', 'h264', 'HEVC']
		] as const)(
			'keeps the file when a %s title holds %s no more: %s',
			async (tag, codec, found) => {
				const scores = await scoreClaim({ type: 'codec', codec });
				await seedMeasured('1080p', scores, {
					sceneName: 'Example.Show.S01E01.1080p.WEB-DL.DDP5.1-OLD'
				});
				probed({ videoCodec: found });
				const log = await expectLeft(titled(`1080p.WEB.${tag}`), '1080p');
				expect(log).toContain(`the file is ${found} where the title says ${codec}`);
			}
		);

		it.each([
			['x264', 'h264', 'H.264'],
			['x265', 'h265', 'HEVC'],
			['AV1', 'av1', 'AV1'],
			['VC-1', 'vc1', 'VC-1'],
			['MPEG2', 'mpeg2', 'MPEG-2'],
			['XviD', 'xvid', 'MPEG-4'],
			['DivX', 'divx', 'MPEG-4'],
			['x265', 'h265', 'WMV3']
		] as const)(
			'control: takes a %s title as %s when the probe says %s',
			async (tag, codec, found) => {
				const scores = await scoreClaim({ type: 'codec', codec });
				await seedMeasured('1080p', scores, {
					sceneName: 'Example.Show.S01E01.1080p.WEB-DL.DDP5.1-OLD'
				});
				probed({ videoCodec: found });
				await expectTaken(titled(`1080p.WEB.${tag}`));
			}
		);

		it('control: does not add a codec to a title that names none', async () => {
			await seedMeasured('480p', { 'codec-x265': -5000 });
			probed({ videoCodec: 'HEVC' });
			await expectTaken(titled('1080p.WEB'));
		});

		it('names only what the title claims and the file is not', async () => {
			await seedMeasured('720p');
			probed({ width: 1280, height: 720 });
			const log = await expectLeft(titled('1080p.WEB.x264'), '720p');
			expect(log).not.toContain('H.264');
		});

		it.each([
			['HDR10', 'hdr10'],
			['DV', 'dolby-vision'],
			['HLG', 'hlg']
		] as const)('keeps the file when a %s title holds 8 bit SDR', async (tag, hdr) => {
			const scores = await scoreClaim({ type: 'hdr', hdr });
			await seedMeasured('1080p', scores);
			probed({});
			const log = await expectLeft(titled(`1080p.WEB.${tag}.x264`), '1080p');
			expect(log).toContain(`the file is 8 bit SDR where the title says ${hdr}`);
		});

		it('control: has nothing to say against a title that says SDR', async () => {
			await seedMeasured('1080p');
			probed({});
			const log = await expectLeft(titled('1080p.WEB.SDR.x264'), '1080p');
			expect(log).not.toContain('the file is');
		});

		it.each<[string, string, 'hdr10' | 'dolby-vision', Partial<MediaInfo>]>([
			['10 bit without an HDR format', 'HDR10', 'hdr10', { videoBitDepth: 10 }],
			['of unknown bit depth', 'HDR10', 'hdr10', { videoBitDepth: undefined }],
			['8 bit with an HDR format', 'HDR10', 'hdr10', { videoHdrFormat: 'HDR' }],
			[
				'HDR10 where the title says Dolby Vision',
				'DV',
				'dolby-vision',
				{ videoBitDepth: 10, videoHdrFormat: 'HDR10' }
			]
		])('control: takes the title for a file that is %s', async (_, tag, hdr, video) => {
			const scores = await scoreClaim({ type: 'hdr', hdr });
			await seedMeasured('1080p', scores);
			probed(video);
			await expectTaken(titled(`1080p.WEB.${tag}.x264`));
		});

		it('judges the codec also when the title names no resolution', async () => {
			const scores = await scoreClaim({ type: 'codec', codec: 'h265' });
			await seedMeasured('1080p', scores, {
				sceneName: 'Example.Show.S01E01.1080p.WEB-DL.DDP5.1-OLD'
			});
			probed({});
			await expectLeft(titled('WEB.x265'), '1080p');
		});

		it('judges each file of a pack by its own probe', async () => {
			const scoringProfileId = `by-probe-${randomUUID()}`;
			await seedProfile(scoringProfileId, {
				formatScores: { 'resolution-1080p': 1000, 'resolution-720p': 500 }
			});
			await seedShow(['720p', '720p', null], { scoringProfileId });
			extractMediaInfo.mockImplementation(async (path: string) =>
				path.includes('S01E02')
					? { videoCodec: 'H.264', width: 1280, height: 720 }
					: { videoCodec: 'H.264', width: 1920, height: 1080 }
			);
			await importPack(['S01E01', 'S01E02', 'S01E03']);
			await expectFromPack(1);
			await expectKept(2, '720p');
			await expectFromPack(3);
		});

		it('is not downloaded again when the file is worse than its title says', async () => {
			await seedMeasured('720p');
			probed({ width: 1280, height: 720 });
			const release = { title: titled('1080p.WEB.x264'), files: FILES };
			expect(await offer([release, release, release])).toEqual([release.title]);
			await expectKept(1, '720p');
			expect(await filesOf(2)).toHaveLength(1);
			expect(await testDb.db.select().from(blocklist)).toMatchObject([
				{ title: release.title, indexerId: null, reason: 'bad_release' }
			]);
		});

		const storedProbe = (width: number, height: number) =>
			({ videoCodec: 'H.264', width, height }) as MediaInfo;

		it.each([
			['its scene name', {}],
			['the name of the file', { sceneName: null }]
		])('takes the title when the library file is not what %s says', async (_, name) => {
			await seedMeasured('720p', {}, { ...name, mediaInfo: storedProbe(640, 360) });
			probed({ width: 1280, height: 720 });
			await expectTaken(titled('1080p.WEB.x264'));
			expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
		});

		it('takes the title when one of two library files is not what its name says', async () => {
			await seedMeasured('720p', {}, { mediaInfo: storedProbe(640, 360) });
			await addLibraryFile([1], '480p', { mediaInfo: storedProbe(720, 480) });
			probed({ width: 1280, height: 720 });
			await expectTaken(titled('1080p.WEB.x264'));
		});

		it('control: keeps a library file whose probe agrees with its name', async () => {
			await seedMeasured('720p', {}, { mediaInfo: storedProbe(1280, 720) });
			probed({ width: 1280, height: 720 });
			await expectLeft(titled('1080p.WEB.x264'), '720p');
		});

		/** What the probe makes of an MP4 with its cover picture ahead of the video. */
		async function probedWithCover(width: number, height: number) {
			const { MediaInfoService } = await vi.importActual<
				typeof import('#lib/server/library/media-info.js')
			>('#lib/server/library/media-info.js');
			const parser = MediaInfoService.getInstance() as unknown as {
				parseFFprobeOutput: (output: object, path: string) => MediaInfo;
			};
			const picture = { index: 0, codec_type: 'video', codec_name: 'mjpeg', pix_fmt: 'yuvj420p' };
			const mediaInfo = parser.parseFFprobeOutput(
				{
					format: { format_name: 'mp4' },
					streams: [
						{ ...picture, width: 600, height: 882, disposition: { attached_pic: 1 } },
						{
							index: 1,
							codec_type: 'video',
							codec_name: 'h264',
							pix_fmt: 'yuv420p',
							width,
							height
						}
					]
				},
				'/downloads/video.mp4'
			);
			expect(mediaInfo).toMatchObject({ videoCodec: 'MJPEG', width: 600, height: 882 });
			extractMediaInfo.mockResolvedValue(mediaInfo);
		}

		it('control: does not take the cover picture of a file for its video', async () => {
			await seedMeasured('720p');
			await probedWithCover(1920, 1080);
			await expectTaken(titled('1080p.WEB.x264'));
			expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
		});

		it.each([
			['1080p.WEB.x264', 'the file is 1280x720 where the title says 1080p'],
			['720p.WEB.x265', 'the file is H.264 where the title says h265'],
			['720p.WEB.HDR10.x264', 'the file is 8 bit SDR where the title says hdr10']
		])('measures the video behind a cover picture: %s', async (tags, found) => {
			const scores = await scoreClaim({
				type: tags.includes('HDR10') ? 'hdr' : 'codec',
				...(tags.includes('HDR10') ? { hdr: 'hdr10' } : { codec: 'h265' })
			});
			await seedMeasured('720p', tags.startsWith('720p') ? scores : {}, {
				sceneName: 'Example.Show.S01E01.720p.WEB-DL.DDP5.1-OLD'
			});
			await probedWithCover(1280, 720);
			const log = await expectLeft(titled(tags), '720p');
			expect(log).toContain(found);
		});

		it('goes by the video behind a cover picture when the title names no resolution', async () => {
			await seedMeasured('720p');
			await probedWithCover(1920, 1080);
			await expectTaken(titled('WEB.x264'));
		});

		it.each(['MJPEG', 'PNG', 'BMP', 'GIF', 'WEBP'])(
			'control: measures nothing when all the probe knows is a %s picture',
			async (videoCodec) => {
				await seedMeasured('720p');
				probed({ videoCodec, width: 600, height: 882 });
				await expectTaken(titled('1080p.WEB.x264'));
			}
		);

		it.each<[string, QueueOverrides]>([
			['that a person picked', { isAutomatic: false, grabReason: 'manual' }],
			['found by a search the user started', { isAutomatic: true, grabReason: 'manual' }]
		])('control: replaces the file with a download %s', async (_, queue) => {
			await seedMeasured('720p');
			probed({ width: 1280, height: 720 });
			const title = titled('1080p.WEB.x264');
			await importPack(FILES, { title, ...queue });
			expect((await filesOf(1)).map((file) => file.sceneName)).toEqual([title]);
		});
	});

	describe('a download that runs much shorter than the library file', () => {
		const FILES = ['S01E01', 'S01E02'];
		type MediaInfo = NonNullable<typeof episodeFiles.$inferSelect.mediaInfo>;

		const runs = (minutes: number): MediaInfo => ({
			videoCodec: 'H.264',
			width: 1920,
			height: 1080,
			runtime: minutes * 60
		});

		const downloadRuns = (minutes: number, video: Partial<MediaInfo> = {}) =>
			extractMediaInfo.mockResolvedValue({ ...runs(minutes), ...video });

		/** The metadata's running time, for these episodes or for all. */
		async function setRuntime(minutes: number, ...numbers: number[]) {
			for (const [index, id] of episodeIds.entries()) {
				if (numbers.length > 0 && !numbers.includes(index + 1)) continue;
				await testDb.db.update(episodes).set({ runtime: minutes }).where(eq(episodes.id, id));
			}
		}

		/** A 720p library file for the first episode, none for the second. */
		async function seedRunning(minutes: number, metadata?: number) {
			await seedShow([null, null]);
			await addLibraryFile([1], '720p', { mediaInfo: runs(minutes) });
			await testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, episodeIds[0]));
			if (metadata !== undefined) await setRuntime(metadata);
		}

		async function expectTaken(names = FILES, overrides: QueueOverrides = {}) {
			const { row, log } = await importPack(names, overrides);
			expect(row.status).toBe('imported');
			expect((await filesOf(1)).map((file) => file.sceneName)).toEqual([PACK]);
			return log;
		}

		async function expectLeft(names = FILES) {
			const { row, log } = await importPack(names);
			expect(row.status).toBe('imported');
			await expectKept(1, '720p');
			expect(await filesOf(2)).toHaveLength(1);
			return log.join('\n');
		}

		it('keeps the file and says both running times', async () => {
			await seedRunning(44);
			downloadRuns(22);
			expect(await expectLeft()).toContain(
				'no upgrade for the library file:' +
					' it runs 44 minutes, the download 22: less than 60 percent as long'
			);
		});

		it.each([
			['just under 60 percent', 23.9, false],
			['60 percent', 24, true],
			['a PAL speed-up shorter', 38.4, true],
			['longer', 50, true]
		])('judges a download that is %s of 40 minutes', async (_, minutes, isTaken) => {
			await seedRunning(40);
			downloadRuns(minutes);
			await (isTaken ? expectTaken() : expectLeft());
		});

		it.each([
			[60, 42],
			[30, 22]
		])(
			'control: replaces a recording of %i minutes with adverts by the %i of the episode',
			async (library, minutes) => {
				await seedRunning(library);
				downloadRuns(minutes);
				await expectTaken();
			}
		);

		it.each([
			[40, 23.9, 'it runs 40 minutes, the download 23:'],
			[40.4, 24.2, 'it runs 41 minutes, the download 24:']
		])(
			'gives numbers that agree with the limit for %i and %d minutes',
			async (library, minutes, text) => {
				await seedRunning(library);
				downloadRuns(minutes);
				expect(await expectLeft()).toContain(text);
			}
		);

		it.each<[string, Partial<MediaInfo>]>([
			['was not probed for it', { runtime: undefined }],
			['runs for no time', { runtime: 0 }],
			['has a negative running time', { runtime: -5 }],
			['is a stream', { containerFormat: 'strm' }]
		])('control: says nothing when the download %s', async (_, video) => {
			await seedRunning(44);
			downloadRuns(22, video);
			await expectTaken();
		});

		it.each<[string, Partial<typeof episodeFiles.$inferInsert>]>([
			['was never probed', { mediaInfo: null }],
			['has no running time', { mediaInfo: { ...runs(44), runtime: undefined } }],
			['has a running time of days', { mediaInfo: runs(30 * 60) }],
			['was probed as a stream', { mediaInfo: { ...runs(44), containerFormat: 'strm' } }]
		])('control: says nothing when the library file %s', async (_, library) => {
			await seedRunning(44);
			await testDb.db.update(episodeFiles).set(library);
			downloadRuns(22);
			await expectTaken();
		});

		describe('with the running time of the episode in the metadata', () => {
			it.each([
				['two episodes', 22, 44, 22],
				['a film', 45, 110, 45],
				['an extended cut', 22, 40, 22],
				['two episodes, the download a little short of it', 36, 70, 45]
			])(
				'replaces a longer library file with a whole episode: %s',
				async (_, download, library, metadata) => {
					await seedRunning(library, metadata);
					downloadRuns(download);
					await expectTaken();
				}
			);

			it.each([
				['is half of it', 22, 44, 44],
				['is shorter than it by more than the allowance', 34, 70, 45],
				['is longer than it by more than the allowance', 30, 90, 22],
				['is not known', 22, 44, 0]
			])('keeps the file when the metadata time %s', async (_, download, library, metadata) => {
				await seedRunning(library, metadata);
				downloadRuns(download);
				await expectLeft();
			});

			it('takes a download a little longer than the metadata says', async () => {
				await seedRunning(44, 20);
				downloadRuns(23);
				await expectTaken();
			});
		});

		it('is not downloaded again, though the grab counts its gain', async () => {
			await seedRunning(44);
			downloadRuns(22);
			const release = { files: FILES };
			expect(await offer([release, release, release])).toEqual([PACK]);
			await expectKept(1, '720p');
			expect(await filesOf(2)).toHaveLength(1);
			expect(await testDb.db.select().from(blocklist)).toMatchObject([
				{ title: PACK, indexerId: null, reason: 'bad_release' }
			]);
		});

		it.each<[string, QueueOverrides]>([
			['that a person picked', { isAutomatic: false, grabReason: 'manual' }],
			['found by a search the user started', { isAutomatic: true, grabReason: 'manual' }]
		])('control: replaces the file with a download %s', async (_, queue) => {
			await seedRunning(44);
			downloadRuns(22);
			await expectTaken(FILES, queue);
		});

		it('keeps both files of an episode when one of them runs much longer', async () => {
			await seedRunning(22);
			await addLibraryFile([1], '480p', { mediaInfo: runs(44) });
			downloadRuns(22);
			await importPack(FILES);
			expect(await filesOf(1)).toHaveLength(2);
		});

		it('keeps the file of a special as well', async () => {
			await seedRunning(44);
			await testDb.db.update(episodes).set({ seasonNumber: 0 });
			await testDb.db.update(seasons).set({ seasonNumber: 0 });
			await testDb.db.update(episodeFiles).set({ seasonNumber: 0 });
			downloadRuns(22);
			await importPack(['S00E01', 'S00E02'], { seasonNumber: 0 });
			await expectKept(1, '720p');
		});

		/** Two episodes, in one library file or in two, with the metadata's time for each. */
		async function seedPair(files: number[], metadata?: number) {
			await seedShow([null, null]);
			if (files.length === 1) {
				await addLibraryFile([1, 2], '720p', { mediaInfo: runs(files[0]) });
			} else {
				for (const [index, minutes] of files.entries()) {
					await addLibraryFile([index + 1], '720p', { mediaInfo: runs(minutes) });
				}
			}
			await testDb.db.update(episodes).set({ hasFile: true });
			if (metadata !== undefined) await setRuntime(metadata);
		}

		const importDouble = () => importPack(['S01E01E02']);
		const names = async () => (await testDb.db.select().from(episodeFiles)).map((f) => f.sceneName);

		it.each([
			['replaces two files with one of both, as long as they are', [22, 22], 44, true],
			['keeps two files that one half as long would replace', [22, 22], 22, false],
			['replaces a file of both with one as long', [44], 44, true],
			['keeps a file of both that one half as long would replace', [44], 22, false]
		])('%s', async (_, files, minutes, isTaken) => {
			await seedPair(files);
			downloadRuns(minutes);
			await importDouble();
			expect(await names()).toEqual(isTaken ? [PACK] : expect.not.arrayContaining([PACK]));
		});

		it('says that the times are those for each episode', async () => {
			await seedPair([44]);
			downloadRuns(22);
			const { log } = await importDouble();
			expect(log.join('\n')).toContain('for each episode it runs 22 minutes, the download 11:');
		});

		it.each([
			['replaces a file of both for one of them with one of half the time', 44, 22, true],
			['keeps a file of both when a download for both is short', 44, 26, false]
		])('%s', async (_, library, minutes, isTaken) => {
			await seedPair([library]);
			downloadRuns(minutes);
			if (minutes === 22) await importPack(['S01E01', 'S01E02']);
			else await importDouble();
			expect((await names()).includes(PACK)).toBe(isTaken);
		});

		it('adds up the metadata of the episodes of the download', async () => {
			// Two files of one episode each that are twice as long as that: both wrong.
			await seedPair([44, 44], 22);
			downloadRuns(44);
			await importDouble();
			expect(await names()).toEqual([PACK]);
		});

		it('control: has no referee when one of the episodes has no time', async () => {
			await seedPair([90], 22);
			await setRuntime(0, 2);
			// As long as the one time that is known, which is not the time of both.
			downloadRuns(22);
			await importDouble();
			expect(await names()).not.toContain(PACK);
		});
	});
});
