/**
 * An automatic import never replaces a library file that has a wanted audio
 * language with a file that is proven to lack it. When the title of the
 * release claimed the language, another release is searched for right away.
 *
 * Real files, database, blocklist and download monitor; the probe, the search
 * and the notifications are stubs.
 */

import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
	type MockInstance
} from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	acquisitionIntents,
	blocklist,
	deadDownloadSearches,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	importOperations,
	indexers,
	languageProfiles,
	languageSettings,
	monitoringSettings,
	movieFiles,
	movies,
	rootFolders,
	seasons,
	series
} from '#lib/server/db/schema.js';

import { matchesImportError } from '#lib/types/activity.js';

const testDb: TestDatabase = createTestDb();

const { warnings } = vi.hoisted(() => ({ warnings: [] as unknown[][] }));
vi.mock('#lib/logging/index.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('#lib/logging/index.js')>();
	return {
		...original,
		createChildLogger: (...args: Parameters<typeof original.createChildLogger>) => {
			const logger = original.createChildLogger(...args);
			const warn = logger.warn.bind(logger) as (...entry: unknown[]) => void;
			logger.warn = (...entry: unknown[]) => {
				warnings.push(entry);
				warn(...entry);
			};
			return logger;
		}
	};
});

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const removeDownload = vi.fn();
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: vi.fn().mockResolvedValue({ removeDownload }),
		getEnabledClients: vi.fn().mockResolvedValue([])
	})
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/media-info.js')>();
	return {
		...actual,
		mediaInfoService: { extractMediaInfo: (...args: unknown[]) => extractMediaInfo(...args) }
	};
});

const searchForMovie = vi.fn();
const searchBulkEpisodes = vi.fn();
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchForMovie, searchBulkEpisodes }
}));

const publishImport = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/notifications/core/app-events.js')>()),
	publishImport
}));

const { invalidateRootFolderPathCache } = await import('#lib/server/filesystem/path-guard.js');
const { ImportService } = await import('./ImportService');
const { getDownloadMonitor } = await import('../monitoring/DownloadMonitorService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');

const CLIENT_ID = 'dc-guard';
const DAY_MS = 24 * 60 * 60 * 1000;
/** The size of a file of the download, see addVideo(). */
const NEW_SIZE = 60 * 1024 * 1024;
const CLAIMING_MOVIE = 'Test.Movie.2026.German.DL.2160p.WEB.h265-NEW';
const HONEST_MOVIE = 'Test.Movie.2026.2160p.WEB.h265-NEW';
const CLAIMING_PACK = 'Test.Show.S01.German.DL.2160p.WEB.h265-NEW';
const KEPT = 'the file has only English audio; the existing file with German audio was kept';
const SKIP = ' - automatic searches will skip this release';
const SEARCHED = '; a new search was started';

type Audio = Array<string | undefined>;
type QueueOverrides = Partial<typeof downloadQueue.$inferInsert>;
interface ImportOutcome {
	success: boolean;
	failureReason?: string;
	importedFiles: Array<{ destPath?: string; transferMode?: string }>;
	failedFiles: unknown[];
}

/** Media info as the probe stores it for a local file. */
function probed(...languages: Audio) {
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

/** What a file probed before the per-track inventory existed has. */
function probedLegacy(...languages: string[]) {
	return { videoCodec: 'hevc', width: 1920, height: 1080, audioLanguages: languages };
}

async function exists(path: string) {
	return access(path).then(
		() => true,
		() => false
	);
}

describe('ImportService audio guard', () => {
	let rootDir: string;
	let workDir: string;
	/** The missing languages without which the grab would not have been approved. */
	let takenFor: string[] | undefined;
	let downloadDir: string;
	let cleanupUsenetSource: MockInstance<(sourcePath: string) => Promise<void>>;

	beforeAll(async () => {
		await testDb.db.insert(indexers).values({
			id: 'indexer-1',
			name: 'Indexer',
			definitionId: 'newznab',
			baseUrl: 'http://indexer.example'
		});
		await testDb.db.insert(languageProfiles).values({
			id: 'profile',
			name: 'Profile',
			audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
			subtitles: [],
			cutoffRank: null,
			minimumScore: 70,
			upgradesAllowed: true
		});
	});

	beforeEach(async () => {
		clearTestDb(testDb);
		await testDb.db.delete(downloadHistory);
		await testDb.db.delete(importOperations);
		await testDb.db.delete(deadDownloadSearches);
		await testDb.db.delete(monitoringSettings);
		await testDb.db.delete(acquisitionIntents);
		takenFor = undefined;
		await useAudioPreference({ languages: ['de'] });
		await testDb.db
			.insert(languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'profile' })
			.onConflictDoUpdate({ target: languageSettings.id, set: { defaultProfileId: 'profile' } });
		extractMediaInfo.mockReset();
		removeDownload.mockReset();
		publishImport.mockReset();
		searchForMovie.mockReset().mockResolvedValue({ success: true });
		searchBulkEpisodes.mockReset().mockResolvedValue({ results: [], summary: { grabbed: 1 } });
		rootDir = await mkdtemp(join(tmpdir(), 'cinephage-guard-root-'));
		workDir = await mkdtemp(join(tmpdir(), 'cinephage-guard-dl-'));
		// As deep as a real one: the cleanup refuses to delete anything shorter.
		downloadDir = join(workDir, 'downloads', 'complete', 'release');
		cleanupUsenetSource = vi.spyOn(
			ImportService.prototype as unknown as {
				cleanupUsenetSource: (sourcePath: string) => Promise<void>;
			},
			'cleanupUsenetSource'
		);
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
		invalidateRootFolderPathCache();
		ImportService.resetInstance();
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
		await cleanupDone();
		cleanupUsenetSource.mockRestore();
		await rm(workDir, { recursive: true, force: true });
	});

	async function useAudioPreference(audio: {
		languages: string[];
		preferOriginal?: boolean;
		requireAll?: boolean;
	}) {
		await testDb.db
			.update(languageProfiles)
			.set({ audio: { preferOriginal: false, mode: 'prefer', ...audio } })
			.where(eq(languageProfiles.id, 'profile'));
	}

	/** The import does not wait for the cleanup of the download folder. */
	async function cleanupDone() {
		await Promise.all(cleanupUsenetSource.mock.results.map((call) => call.value));
	}

	async function addVideo(name: string) {
		// A test may import twice, and a complete import deletes the folder.
		await mkdir(downloadDir, { recursive: true });
		const path = join(downloadDir, name);
		await writeFile(path, 'new');
		await truncate(path, 60 * 1024 * 1024);
		return path;
	}

	async function addLibraryFile(path: string) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, 'old');
	}

	async function runImport(method: 'importMovie' | 'importSeries', overrides: QueueOverrides) {
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: CLIENT_ID,
			downloadId: 'dl-1',
			indexerId: 'indexer-1',
			protocol: 'usenet',
			status: 'importing',
			isAutomatic: true,
			outputPath: downloadDir,
			...overrides
		} as typeof downloadQueue.$inferInsert);
		await testDb.db.insert(acquisitionIntents).values({
			mediaType: method === 'importMovie' ? 'movie' : 'tv',
			qualitySlot: 'single',
			protocol: 'usenet',
			releaseTitle: overrides.title ?? 'Test',
			source: 'automatic',
			queueId: id,
			decision: { upgradeStatus: 'upgrade', takenForLanguages: takenFor }
		});
		const load = async () =>
			(await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id)))[0];
		const worker = new ImportWorker({ queueItemId: id, mediaType: 'movie', title: 'Test' });
		const service = ImportService.getInstance() as unknown as Record<
			typeof method,
			(
				queueItem: typeof downloadQueue.$inferSelect,
				worker: InstanceType<typeof ImportWorker>,
				importOptions: Record<string, unknown>,
				canMoveFiles: boolean
			) => Promise<ImportOutcome>
		>;
		const result = await service[method](await load(), worker, {}, true);
		await cleanupDone();
		await (getDownloadMonitor() as unknown as { lastResearch: Promise<void> }).lastResearch;
		return {
			result,
			row: await load(),
			history: await testDb.db.select().from(downloadHistory),
			entries: await testDb.db.select().from(blocklist)
		};
	}

	interface ExistingMovieFile {
		name?: string;
		mediaInfo: ReturnType<typeof probedLegacy> | null;
		/** What a probe of the file finds; `null` for a probe that fails. */
		onDisk?: Audio | null;
		resolution?: string;
		infoHash?: string;
		isPlaceholder?: boolean;
	}

	async function upgradeMovie(
		existing: ExistingMovieFile[],
		incoming: Audio | null,
		queue: QueueOverrides = {},
		movie: Partial<typeof movies.$inferInsert> = {}
	) {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 42,
			title: 'Test Movie',
			year: 2026,
			path: 'Test Movie (2026)',
			rootFolderId: 'rf-movies',
			originalLanguage: 'en',
			monitored: true,
			hasFile: true,
			...movie
		});
		const paths: string[] = [];
		for (const [index, file] of existing.entries()) {
			const relativePath = file.name ?? `Old ${index}.mkv`;
			await testDb.db.insert(movieFiles).values({
				movieId,
				relativePath,
				size: 3,
				quality: { resolution: file.resolution ?? '1080p' },
				mediaInfo: file.mediaInfo as typeof movieFiles.$inferInsert.mediaInfo,
				infoHash: file.infoHash,
				isPlaceholder: file.isPlaceholder
			});
			const path = join(rootDir, 'movies', 'Test Movie (2026)', relativePath);
			await addLibraryFile(path);
			paths.push(path);
		}
		const before = await testDb.db.select().from(movieFiles);
		const source = await addVideo('Test.Movie.2026.mkv');
		extractMediaInfo.mockImplementation(async (path: string) => {
			const old = existing[paths.indexOf(path)];
			const audio = old ? (old.onDisk ?? null) : incoming;
			return audio && probed(...audio);
		});
		const outcome = await runImport('importMovie', { title: CLAIMING_MOVIE, movieId, ...queue });
		const files = await testDb.db.select().from(movieFiles);
		const [movieRow] = await testDb.db.select().from(movies);
		return { ...outcome, movie: movieRow, paths, source, before, files };
	}

	/** Existing file and download per episode; `null` for no existing file. */
	async function upgradeShow(
		plan: Array<{
			/** `unprobed` for a file without a probe result. */
			old: ReturnType<typeof probedLegacy> | 'unprobed' | null;
			new: Audio | null;
			/** The library file is this very file: of the same size, with the same probe result. */
			isCopy?: boolean;
			strm?: boolean;
			/** What a probe of an unprobed file finds; `null` when it fails. */
			onDisk?: Audio | null;
			monitored?: boolean;
		}>,
		queue: QueueOverrides = {},
		episodeOverrides: Partial<typeof episodes.$inferInsert> = {}
	) {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 43,
			title: 'Test Show',
			year: 2026,
			path: 'Test Show (2026)',
			rootFolderId: 'rf-tv',
			monitored: true,
			seasonFolder: true
		});
		const seasonId = randomUUID();
		await testDb.db
			.insert(seasons)
			.values({ id: seasonId, seriesId, seasonNumber: 1, monitored: true });
		const episodeIds: string[] = [];
		const paths: string[] = [];
		for (const [index, episode] of plan.entries()) {
			const [row] = await testDb.db
				.insert(episodes)
				.values({
					seriesId,
					seasonId,
					seasonNumber: 1,
					episodeNumber: index + 1,
					title: 'Episode',
					hasFile: episode.old !== null,
					monitored: episode.monitored,
					...episodeOverrides
				})
				.returning();
			episodeIds.push(row.id);
			const relativePath = `Season 01/Old E0${index + 1}.${episode.strm ? 'strm' : 'mkv'}`;
			paths.push(join(rootDir, 'tv', 'Test Show (2026)', relativePath));
			if (episode.old) {
				await testDb.db.insert(episodeFiles).values({
					seriesId,
					seasonNumber: 1,
					episodeIds: [row.id],
					relativePath,
					size: episode.isCopy ? NEW_SIZE : 3,
					mediaInfo: (episode.old === 'unprobed'
						? null
						: episode.old) as typeof episodeFiles.$inferInsert.mediaInfo
				});
				await addLibraryFile(paths[index]);
				if (episode.isCopy) await truncate(paths[index], NEW_SIZE);
			}
			await addVideo(`Test.Show.S01E0${index + 1}.mkv`);
		}
		extractMediaInfo.mockImplementation(async (path: string) => {
			const old = plan[paths.indexOf(path)];
			const audio = old ? (old.onDisk ?? null) : plan[Number(/S01E0(\d)/.exec(path)![1]) - 1].new;
			return audio && probed(...audio);
		});
		const outcome = await runImport('importSeries', {
			title: CLAIMING_PACK,
			seriesId,
			seasonNumber: 1,
			episodeIds,
			...queue
		});
		const files = await testDb.db.select().from(episodeFiles);
		/** Relative paths of the files that cover an episode. */
		const filesOf = (index: number) =>
			files
				.filter((file) => file.episodeIds?.includes(episodeIds[index]))
				.map((file) => file.relativePath);
		return { ...outcome, seriesId, episodeIds, paths, files, filesOf };
	}

	const german = () => probed('ger');
	const english = () => probed('eng');

	describe('movie', () => {
		it('refuses a mislabelled upgrade and leaves library and download untouched', async () => {
			const outcome = await upgradeMovie([{ mediaInfo: german() }], ['eng']);

			expect(outcome.result).toMatchObject({
				success: false,
				failureReason: 'audio_language_loss',
				importedFiles: []
			});
			expect(await readFile(outcome.paths[0], 'utf8')).toBe('old');
			expect(outcome.files).toEqual(outcome.before);
			expect(outcome.movie.hasFile).toBe(true);
			expect(await testDb.db.select().from(importOperations)).toHaveLength(0);

			expect(await exists(outcome.source)).toBe(true);
			expect(removeDownload).not.toHaveBeenCalled();

			const reason = `Release title claims German audio, but ${KEPT}${SKIP}${SEARCHED}`;
			expect(outcome.row).toMatchObject({
				status: 'failed',
				importFailed: true,
				errorMessage: reason
			});
			expect(outcome.history).toHaveLength(1);
			expect(outcome.history[0]).toMatchObject({ status: 'failed', statusReason: reason });
			expect(outcome.movie.consecutiveFailureCount).toBe(1);
			expect(outcome.entries).toHaveLength(1);
			expect(outcome.entries[0]).toMatchObject({ reason: 'bad_release', title: CLAIMING_MOVIE });
		});

		it.each([CLAIMING_MOVIE, HONEST_MOVIE])(
			'is an import failure for the activity page: %s',
			async (title) => {
				const { row } = await upgradeMovie([{ mediaInfo: german() }], ['eng'], { title });
				expect(matchesImportError(row.errorMessage!.toLowerCase())).toBe(true);
			}
		);

		it('is logged as a routine outcome, not as an error', async () => {
			const worker = new ImportWorker({ queueItemId: 'q', mediaType: 'movie', title: 'Test' });
			const running = worker.run();
			worker.fail(KEPT, { expected: true });
			await running;
			expect(worker.status).toBe('failed');
			expect(worker.logs.map((entry) => entry.level)).not.toContain('error');

			const broken = new ImportWorker({ queueItemId: 'q', mediaType: 'movie', title: 'Test' });
			const failing = broken.run();
			broken.fail('Failed to transfer file');
			await failing;
			expect(broken.logs.filter((entry) => entry.level === 'error')).toHaveLength(2);
		});

		it('is logged without a stack trace', async () => {
			const { row } = await upgradeMovie([{ mediaInfo: german() }], ['eng']);
			await testDb.db
				.update(downloadQueue)
				.set({ status: 'completed', importFailed: false })
				.where(eq(downloadQueue.id, row.id));
			const log = vi.spyOn(ImportWorker.prototype, 'log');
			try {
				const result = await ImportService.getInstance().processImport(row.id);
				await vi.waitFor(() =>
					expect(log.mock.calls.at(-1)?.[1]).toBe(`Worker failed: ${result.error}`)
				);
				expect(result.failureReason).toBe('audio_language_loss');
				expect(
					log.mock.calls.slice(-2).map(([level, message, data]) => [level, message, data])
				).toEqual([
					['info', `Import refused: ${result.error}`, undefined],
					['info', `Worker failed: ${result.error}`, { error: result.error }]
				]);
			} finally {
				log.mockRestore();
			}
		});

		it('gives an honest release the entry of a failed import, for a week', async () => {
			const { row, entries } = await upgradeMovie([{ mediaInfo: german() }], ['eng'], {
				title: HONEST_MOVIE
			});

			expect(row.errorMessage).toBe(`Not imported: ${KEPT}${SKIP}`);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ reason: 'import_failed', message: row.errorMessage });
			const days = (new Date(entries[0].expiresAt!).getTime() - Date.now()) / DAY_MS;
			expect(days).toBeGreaterThan(6);
			expect(days).toBeLessThanOrEqual(7);
		});

		it('refuses before the transfer when the new file would get the same path', async () => {
			// Import once to learn the name, then offer a file that maps to it.
			const first = await upgradeMovie([], ['ger']);
			const path = first.result.importedFiles[0].destPath!;
			await writeFile(path, 'old');
			await testDb.db.delete(downloadQueue);
			await addVideo('Test.Movie.2026.mkv');
			extractMediaInfo.mockResolvedValue(probed('eng'));

			const { result } = await runImport('importMovie', {
				title: CLAIMING_MOVIE,
				movieId: first.movie.id
			});

			expect(result.success).toBe(false);
			expect(await readFile(path, 'utf8')).toBe('old');
		});

		it('protects a file that was probed before the per-track inventory existed', async () => {
			const { result } = await upgradeMovie([{ mediaInfo: probedLegacy('de') }], ['eng']);
			expect(result.success).toBe(false);
		});

		describe('with German before English in the profile', () => {
			const run = (existing: Audio, incoming: Audio) =>
				upgradeMovie([{ mediaInfo: probed(...existing) }], incoming, { title: HONEST_MOVIE });

			it('refuses English for German, but not German for English', async () => {
				await useAudioPreference({ languages: ['de', 'en'] });
				const refused = await run(['ger'], ['eng']);
				expect(refused.result.success).toBe(false);
				expect(refused.row.errorMessage).toContain(KEPT);
				expect(await exists(refused.paths[0])).toBe(true);

				await testDb.db.delete(movies);
				await testDb.db.delete(downloadQueue);
				const imported = await run(['eng'], ['ger']);
				expect(imported.result.success).toBe(true);
			});

			it('searches again when the refused English file was offered as German', async () => {
				await useAudioPreference({ languages: ['de', 'en'] });
				const { row, entries, paths } = await upgradeMovie([{ mediaInfo: german() }], ['eng']);
				expect(await exists(paths[0])).toBe(true);
				expect(row.errorMessage).toBe(
					`Release title claims German audio, but ${KEPT}${SKIP}${SEARCHED}`
				);
				expect(entries).toMatchObject([{ reason: 'bad_release', title: CLAIMING_MOVIE }]);
			});

			it('ranks the original language first when it is preferred', async () => {
				await useAudioPreference({ languages: ['de', 'en'], preferOriginal: true });
				expect((await run(['eng'], ['ger'])).result.success).toBe(false);

				await testDb.db.delete(movies);
				await testDb.db.delete(downloadQueue);
				expect((await run(['ger'], ['eng'])).result.success).toBe(true);
			});

			it('protects each of them when all are required, whatever else the file has', async () => {
				await useAudioPreference({ languages: ['de', 'en'], requireAll: true });
				expect((await run(['ger', undefined], ['eng'])).result.success).toBe(false);
			});
		});

		it.each([
			['a .strm file', { name: 'Old.strm' }],
			['a file marked as placeholder', { isPlaceholder: true }]
		])('lets a real file replace %s', async (_label, placeholder) => {
			const { result, paths } = await upgradeMovie(
				[{ mediaInfo: german(), ...placeholder }],
				['eng']
			);
			expect(result.success).toBe(true);
			expect(await exists(paths[0])).toBe(false);
		});

		it('leaves a torrent in the client', async () => {
			const { row, source } = await upgradeMovie([{ mediaInfo: german() }], ['eng'], {
				protocol: 'torrent',
				infoHash: 'a'.repeat(40)
			});
			expect(row.status).toBe('failed');
			expect(await exists(source)).toBe(true);
			expect(removeDownload).not.toHaveBeenCalled();
		});

		it.each<[string, ReturnType<typeof probedLegacy>, Audio]>([
			['the new file has the language', probed('ger'), ['ger', 'eng']],
			['the audio of the existing file is unknown', probed(undefined), ['eng']],
			[
				'the existing file has an unknown track besides another language',
				probed('eng', undefined),
				['eng']
			],
			['a track of the new file is untagged', probed('ger'), ['eng', undefined]],
			['a track of the new file names no language', probed('ger'), ['mul']],
			['neither file has the language', probed('eng'), ['fre']]
		])('imports the upgrade when %s', async (_label, existing, incoming) => {
			const { result, paths, files } = await upgradeMovie([{ mediaInfo: existing }], incoming);
			expect(result.success).toBe(true);
			expect(files).toHaveLength(1);
			expect(await exists(paths[0])).toBe(false);
		});

		it('does not take a file that cannot be probed for a mislabelled one', async () => {
			const { row, entries, paths } = await upgradeMovie([{ mediaInfo: german() }], null);
			expect(row).toMatchObject({ status: 'failed', importFailed: false });
			expect(row.errorMessage).toContain('ffprobe');
			expect(entries).toHaveLength(0);
			expect(await exists(paths[0])).toBe(true);
		});

		it('imports a manual grab and reports what it cost', async () => {
			const { result, history, entries, files } = await upgradeMovie(
				[{ mediaInfo: german() }],
				['eng'],
				{ isAutomatic: false }
			);
			expect(result.success).toBe(true);
			expect(files).toHaveLength(1);
			expect(entries).toHaveLength(0);
			expect(history[0].statusReason).toBe(
				'Release title claims German audio, but the imported audio is English; ' +
					'Imported with only English audio although the library had German audio'
			);
		});

		it.each([
			['the profile lists no language', { languages: [], preferOriginal: false }],
			['the profile only prefers the original', { languages: [], preferOriginal: true }]
		])('stays out of the way when %s', async (_label, audio) => {
			await useAudioPreference(audio);
			const { result, history } = await upgradeMovie(
				[{ mediaInfo: german() }],
				['eng'],
				{ title: HONEST_MOVIE },
				{ originalLanguage: 'de' }
			);
			expect(result.success).toBe(true);
			expect(history[0].statusReason).toBeNull();
		});

		it('stays out of the way when there is no language profile', async () => {
			await testDb.db.delete(languageSettings);
			const { result, history } = await upgradeMovie(
				[{ mediaInfo: german() }],
				['eng'],
				{ title: HONEST_MOVIE },
				{ originalLanguage: 'de' }
			);
			expect(result.success).toBe(true);
			expect(history[0].statusReason).toBeNull();
		});

		it('compares with the files of the same resolution only when several are wanted', async () => {
			const wanted = { desiredQualities: ['1080p', '2160p'] } as Partial<
				typeof movies.$inferInsert
			>;
			const existing = { mediaInfo: german(), resolution: '1080p' };

			const fills = await upgradeMovie([existing], ['eng'], {}, wanted);
			expect(fills.result.success).toBe(true);
			expect(await exists(fills.paths[0])).toBe(true);

			await testDb.db.delete(movies);
			const replaces = await upgradeMovie(
				[{ ...existing, resolution: '2160p' }],
				['eng'],
				{},
				wanted
			);
			expect(replaces.result.success).toBe(false);
			expect(await exists(replaces.paths[0])).toBe(true);
		});

		it('protects a second file when the download is identical to the first', async () => {
			const infoHash = 'b'.repeat(40);
			const { result, paths } = await upgradeMovie(
				[{ mediaInfo: english(), infoHash }, { mediaInfo: german() }],
				['eng'],
				{ protocol: 'torrent', infoHash }
			);
			expect(result.success).toBe(false);
			expect(await exists(paths[0])).toBe(true);
			expect(await exists(paths[1])).toBe(true);
		});
	});

	describe('series', () => {
		it('refuses a single episode', async () => {
			const { result, row, paths, filesOf, entries } = await upgradeShow(
				[{ old: german(), new: ['eng'] }],
				{ title: 'Test.Show.S01E01.German.DL.2160p.WEB.h265-NEW' }
			);

			expect(result.success).toBe(false);
			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(row.errorMessage).toBe(
				`Release title claims German audio, but ${KEPT}${SKIP}${SEARCHED}`
			);
			expect(filesOf(0)).toEqual(['Season 01/Old E01.mkv']);
			expect(await readFile(paths[0], 'utf8')).toBe('old');
			expect(entries).toHaveLength(1);
			expect(entries[0].reason).toBe('bad_release');
		});

		it('lets a real file replace a streaming placeholder', async () => {
			const { result, paths } = await upgradeShow([{ old: german(), new: ['eng'], strm: true }]);
			expect(result.success).toBe(true);
			expect(await exists(paths[0])).toBe(false);
		});

		it('decides a pack file by file and replaces only what may be replaced', async () => {
			const { result, row, history, entries, paths, filesOf } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: german(), new: ['ger', 'eng'] },
				{ old: null, new: ['eng'] }
			]);

			expect(result.importedFiles).toHaveLength(2);
			expect(filesOf(0)).toEqual(['Season 01/Old E01.mkv']);
			expect(await readFile(paths[0], 'utf8')).toBe('old');
			// The refusal does not leave a duplicate of the upgraded episode behind.
			expect(filesOf(1)).toHaveLength(1);
			expect(await exists(paths[1])).toBe(false);
			expect(filesOf(2)).toHaveLength(1);

			expect(row.status).toBe('imported');
			const reason = `1 of 3 files not imported: ${KEPT}${SKIP}`;
			// The refused file exists nowhere else, so the download folder stays.
			expect(history[0].statusReason).toBe(`${reason}; download folder kept: ${downloadDir}`);
			expect(await exists(join(downloadDir, 'Test.Show.S01E01.mkv'))).toBe(true);
			// Or the next upgrade search would download the pack for episode 1 again.
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ reason: 'import_failed', message: reason });
			const days = (new Date(entries[0].expiresAt!).getTime() - Date.now()) / DAY_MS;
			expect(days).toBeLessThanOrEqual(7);
			expect(searchBulkEpisodes).not.toHaveBeenCalled();
		});

		it('counts refused files as evidence for the verdict on a pack', async () => {
			const { result, history, entries } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: null, new: ['eng'] }
			]);

			expect(result.importedFiles).toHaveLength(1);
			expect(entries).toHaveLength(1);
			expect(entries[0].reason).toBe('bad_release');
			expect(history[0].statusReason).toContain('Release title claims German audio');
			expect(history[0].statusReason).toContain(`1 of 2 files not imported: ${KEPT}`);
		});

		it('replaces only the file of the imported episode when others are refused or fail', async () => {
			const { result, paths, filesOf, entries, history } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: german(), new: ['ger', 'eng'] },
				{ old: german(), new: null }
			]);

			expect(result.importedFiles).toHaveLength(1);
			expect(result.failedFiles).toHaveLength(2);
			expect(filesOf(0)).toEqual(['Season 01/Old E01.mkv']);
			expect(await exists(paths[0])).toBe(true);
			expect(filesOf(1)).toHaveLength(1);
			expect(await exists(paths[1])).toBe(false);
			expect(filesOf(2)).toEqual(['Season 01/Old E03.mkv']);
			expect(await exists(paths[2])).toBe(true);
			expect(entries.map((entry) => entry.reason)).toEqual(['import_failed']);
			expect(history[0].statusReason).toBe(
				`1 of 3 files not imported: ${KEPT}${SKIP}; Imported 1 of 3 video files;` +
					` 1 could not be imported - download folder kept: ${downloadDir}`
			);
		});

		it('keeps a protected file when the import is recovered from its journal', async () => {
			const { paths, files, filesOf, episodeIds } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: german(), new: ['ger', 'eng'] }
			]);
			const kept = files.find((file) => file.episodeIds?.includes(episodeIds[0]))!;
			const [operation, ...others] = await testDb.db.select().from(importOperations);
			expect(others).toEqual([]);
			expect(operation.pendingOldFileIds).toHaveLength(1);
			expect(operation.pendingOldFileIds).not.toContain(kept.id);

			// As if the process had died before it could close the operation.
			await testDb.db.update(importOperations).set({ status: 'registered' });
			ImportService.resetInstance();
			ImportService.getInstance().start();
			ImportService.resetInstance();

			expect((await testDb.db.select().from(importOperations))[0].status).toBe('completed');
			expect(await exists(paths[0])).toBe(true);
			expect(filesOf(0)).toEqual(['Season 01/Old E01.mkv']);
			expect(await testDb.db.select().from(episodeFiles)).toHaveLength(files.length);
		});

		it('fails a pack of which every file is refused', async () => {
			const { row, entries } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: german(), new: ['eng'] }
			]);

			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(row.errorMessage).toContain('the files have only English audio');
			expect(matchesImportError(row.errorMessage!.toLowerCase())).toBe(true);
			expect(entries).toHaveLength(1);
		});

		it('keeps every old file and retries when another file failed for a technical reason', async () => {
			const { row, entries, paths } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: german(), new: null }
			]);

			expect(row).toMatchObject({ status: 'failed', importFailed: false });
			expect(row.errorMessage).toBe(
				`Failed to import any episodes; 1 of 2 files not imported: ${KEPT}`
			);
			expect(entries).toHaveLength(0);
			expect(await exists(paths[0])).toBe(true);
			expect(await exists(paths[1])).toBe(true);
		});

		it('protects a multi-episode file from the files of a pack', async () => {
			const show = await upgradeShow([
				{ old: null, new: ['ger'] },
				{ old: null, new: ['eng'] }
			]);
			// Same show again, now with one German file for both episodes.
			await testDb.db.delete(episodeFiles);
			await testDb.db.delete(downloadQueue);
			const relativePath = 'Season 01/Old E01-E02.mkv';
			const path = join(rootDir, 'tv', 'Test Show (2026)', relativePath);
			await addLibraryFile(path);
			await testDb.db.insert(episodeFiles).values({
				seriesId: show.seriesId,
				seasonNumber: 1,
				episodeIds: show.episodeIds,
				relativePath,
				size: 3,
				mediaInfo: german() as typeof episodeFiles.$inferInsert.mediaInfo
			});
			await addVideo('Test.Show.S01E01.mkv');
			await addVideo('Test.Show.S01E02.mkv');

			const { result } = await runImport('importSeries', {
				title: CLAIMING_PACK,
				seriesId: show.seriesId,
				seasonNumber: 1,
				episodeIds: show.episodeIds
			});

			expect(result.importedFiles).toHaveLength(1);
			expect(await exists(path)).toBe(true);
		});

		it('leaves a pack to the guard when it has a refused file next to a copy', async () => {
			const { result, entries } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: german(), new: ['ger'], isCopy: true }
			]);

			expect(result.importedFiles.map((file) => file.transferMode)).toEqual(['skip-duplicate']);
			// Not "nothing new" (#653): the refused file is a requested episode.
			expect(entries).toHaveLength(1);
			expect(entries[0].reason).toBe('import_failed');
		});

		it('judges a pack of copies by its audio claim first', async () => {
			const { result, entries, history } = await upgradeShow([
				{ old: english(), new: ['eng'], isCopy: true }
			]);

			expect(result.importedFiles.map((file) => file.transferMode)).toEqual(['skip-duplicate']);
			expect(entries).toHaveLength(1);
			expect(entries[0].message).toContain('Release title claims German audio');
			expect(history[0].statusReason).not.toContain('nothing new');
		});

		it('still notices that a pack has none of the requested episodes (#653)', async () => {
			const plan = [
				{ old: german(), new: ['eng'] },
				{ old: german(), new: ['ger'] }
			];
			const { history, entries } = await upgradeShow(plan, { episodeIds: ['another-episode'] });
			expect(entries).toHaveLength(1);
			expect(history[0].statusReason).toContain('did not contain any of the 1 requested episodes');
			expect(history[0].statusReason).toContain('(2 file(s) mapped');
		});

		it('imports a manual pack and reports what it cost', async () => {
			const { result, history, entries } = await upgradeShow(
				[
					{ old: german(), new: ['eng'] },
					{ old: german(), new: ['eng'] }
				],
				{ isAutomatic: false }
			);
			expect(result.importedFiles).toHaveLength(2);
			expect(entries).toHaveLength(0);
			expect(history[0].statusReason).toContain('although the library had German audio');
		});
	});

	describe('a release that was taken only for its language', () => {
		beforeEach(() => {
			takenFor = ['de'];
		});
		const NEVER = '; it was taken only for this language, so this entry does not expire';

		it.each<[string, Audio, string, string]>([
			['a third language', ['ita'], 'bad_release', 'only Italian audio'],
			['the same language as before', ['eng'], 'bad_release', 'only English audio'],
			['an untagged track', [undefined], 'import_failed', 'no proven German audio'],
			[
				'an untagged track next to it',
				['ger', undefined],
				'import_failed',
				'no proven German audio'
			]
		])('is refused with %s', async (_label, audio, reason, found) => {
			const { result, row, files, before, paths, source, entries } = await upgradeMovie(
				[{ mediaInfo: english() }],
				audio
			);
			expect(result.success).toBe(false);
			expect(files).toEqual(before);
			expect(await readFile(paths[0], 'utf8')).toBe('old');
			expect(await exists(source)).toBe(true);
			expect(row.status).toBe('failed');
			expect(entries).toMatchObject([{ reason, expiresAt: null }]);
			expect(entries[0].message).toContain(
				`the file has ${found}; the existing file with its audio was kept`
			);
			expect(entries[0].message).toContain(NEVER);
			expect(matchesImportError(row.errorMessage!.toLowerCase())).toBe(true);
		});

		it('is imported with a third language when it was taken for its score', async () => {
			takenFor = undefined;
			const { result, files } = await upgradeMovie([{ mediaInfo: english() }], ['ita']);
			expect(result.success).toBe(true);
			expect(files.map((file) => file.mediaInfo?.audioLanguages)).toEqual([['ita']]);
		});

		it('has to bring every language it was taken for', async () => {
			await useAudioPreference({ languages: ['de', 'fr', 'en'], requireAll: true });
			takenFor = ['de', 'fr'];
			const half = await upgradeMovie([{ mediaInfo: english() }], ['ger', 'eng']);
			expect(half.result.success).toBe(false);
			await testDb.db.delete(movies);
			await testDb.db.delete(downloadQueue);
			const all = await upgradeMovie([{ mediaInfo: english() }], ['ger', 'fre', 'eng']);
			expect(all.result.success).toBe(true);
		});

		it('is refused as an episode with a third language', async () => {
			const { result, filesOf, paths, entries } = await upgradeShow(
				[{ old: english(), new: ['ita'] }],
				{ title: 'Test.Show.S01E01.German.DL.2160p.WEB.h265-NEW' }
			);
			expect(result.success).toBe(false);
			expect(filesOf(0)).toEqual(['Season 01/Old E01.mkv']);
			expect(await readFile(paths[0], 'utf8')).toBe('old');
			expect(entries).toMatchObject([{ reason: 'bad_release', expiresAt: null }]);
		});

		it('replaces only the files of a pack for which it keeps its promise', async () => {
			const { result, filesOf, paths, entries } = await upgradeShow([
				{ old: english(), new: ['ger'] },
				{ old: english(), new: ['ita'] },
				{ old: english(), new: ['ger', undefined] },
				{ old: null, new: ['ita'] }
			]);
			expect(result.success).toBe(true);
			expect(result.importedFiles).toHaveLength(2);
			expect(filesOf(0)).not.toContain('Season 01/Old E01.mkv');
			expect(await exists(paths[0])).toBe(false);
			for (const index of [1, 2]) {
				expect(filesOf(index)).toEqual([`Season 01/Old E0${index + 1}.mkv`]);
				expect(await readFile(paths[index], 'utf8')).toBe('old');
			}
			// Nothing to protect: any audio is better than no episode.
			expect(filesOf(3)).toHaveLength(1);
			expect(entries).toMatchObject([{ reason: 'import_failed', expiresAt: null }]);
		});

		it('is blocklisted for good when the guard refuses a lie', async () => {
			await useAudioPreference({ languages: ['de', 'en'] });
			const { result, entries } = await upgradeMovie([{ mediaInfo: english() }], ['fre']);
			expect(result.success).toBe(false);
			expect(entries).toMatchObject([{ reason: 'bad_release', expiresAt: null }]);
		});

		it('is blocklisted for good when it costs another required language', async () => {
			await useAudioPreference({ languages: ['de', 'en'], requireAll: true });
			const { result, entries } = await upgradeMovie([{ mediaInfo: english() }], ['ger'], {
				title: 'Test.Movie.2026.German.MULTi.2160p.WEB.h265-NEW'
			});
			expect(result.success).toBe(false);
			expect(entries).toMatchObject([{ reason: 'import_failed', expiresAt: null }]);
			expect(entries[0].message).toContain(NEVER);
		});

		it('is blocklisted for good when a part of a pack was refused', async () => {
			await useAudioPreference({ languages: ['de', 'en'] });
			const { result, entries } = await upgradeShow([
				{ old: english(), new: ['ger'] },
				{ old: english(), new: ['fre'] }
			]);
			expect(result.success).toBe(true);
			expect(entries).toMatchObject([{ reason: 'import_failed', expiresAt: null }]);
		});

		it('is not blocklisted when it kept its promise, nor when the user picked it', async () => {
			const kept = await upgradeMovie([{ mediaInfo: english() }], ['ger']);
			expect(kept.entries).toHaveLength(0);
			await testDb.db.delete(movies);
			await testDb.db.delete(downloadQueue);
			const picked = await upgradeMovie([{ mediaInfo: english() }], ['eng'], {
				isAutomatic: false
			});
			expect(picked.entries).toHaveLength(0);
		});
	});

	describe('an existing file that was never probed', () => {
		const probedPaths = () => extractMediaInfo.mock.calls.map(([path]) => path);

		it('is probed, stored and protected', async () => {
			const { result, paths, files, row } = await upgradeMovie(
				[{ mediaInfo: null, onDisk: ['ger'] }],
				['eng'],
				{ title: HONEST_MOVIE }
			);

			expect(result).toMatchObject({ success: false, failureReason: 'audio_language_loss' });
			expect(row.errorMessage).toBe(`Not imported: ${KEPT}${SKIP}`);
			expect(await readFile(paths[0], 'utf8')).toBe('old');
			expect(files).toHaveLength(1);
			expect(files[0]).toMatchObject({ size: 3, mediaInfo: { audioLanguages: ['ger'] } });
		});

		it('updates the shortfall flag like a scan', async () => {
			await useAudioPreference({ languages: ['de', 'fr'], requireAll: true });
			const { movie, result } = await upgradeMovie([{ mediaInfo: null, onDisk: ['ger'] }], ['fre']);
			expect(result.success).toBe(false);
			expect(movie.languageShortfall).toBe(true);
		});

		it('is replaced when the probe finds nothing worth keeping', async () => {
			const { result, paths } = await upgradeMovie([{ mediaInfo: null, onDisk: ['fre'] }], ['eng']);
			expect(probedPaths()).toContain(paths[0]);
			expect(result.success).toBe(true);
			expect(await exists(paths[0])).toBe(false);
		});

		// A probe that times out ends like one that fails: the service returns null.
		it('is replaced as before when the probe fails or times out', async () => {
			const { result, paths } = await upgradeMovie([{ mediaInfo: null, onDisk: null }], ['eng']);
			expect(probedPaths()).toContain(paths[0]);
			expect(result.success).toBe(true);
			expect(await exists(paths[0])).toBe(false);
		});

		it.each<[string, Audio, QueueOverrides, ExistingMovieFile]>([
			['the new file has the language', ['ger'], {}, { mediaInfo: null }],
			['the audio of the new file is not settled', [undefined], {}, { mediaInfo: null }],
			['the user picked the release', ['eng'], { isAutomatic: false }, { mediaInfo: null }],
			['it was probed without a usable result', ['eng'], {}, { mediaInfo: probed(undefined) }],
			['it is a placeholder', ['eng'], {}, { mediaInfo: null, name: 'Old.strm' }]
		])('is not probed when %s', async (_label, incoming, queue, existing) => {
			const { result, paths } = await upgradeMovie(
				[{ ...existing, onDisk: ['ger'] }],
				incoming,
				queue
			);
			expect(result.success).toBe(true);
			expect(probedPaths()).not.toContain(paths[0]);
		});

		it('is not probed without a list of languages', async () => {
			await useAudioPreference({ languages: [], preferOriginal: true });
			const { paths } = await upgradeMovie([{ mediaInfo: null, onDisk: ['ger'] }], ['eng']);
			expect(probedPaths()).not.toContain(paths[0]);
		});

		it.each<[string, Audio, QueueOverrides, ExistingMovieFile, string | null]>([
			['the probe fails', ['eng'], {}, { mediaInfo: null, onDisk: null }, 'the probe failed'],
			[
				'a track of the old file is untagged',
				['eng'],
				{},
				{ mediaInfo: probed(undefined) },
				'an audio track names no language'
			],
			[
				'the new file is untagged',
				[undefined],
				{},
				{ mediaInfo: german() },
				'the languages of the new file are unknown'
			],
			['nothing can be lost', ['ger'], {}, { mediaInfo: null }, null],
			[
				'the new file is untagged, but the old one has no listed language',
				[undefined],
				{},
				{ mediaInfo: probed('fre') },
				null
			],
			['the old file is known', ['eng'], {}, { mediaInfo: english() }, null],
			['the user picked it', ['eng'], { isAutomatic: false }, { mediaInfo: null }, null]
		])(
			'says once when it is replaced unjudged: %s',
			async (_label, incoming, queue, file, reason) => {
				warnings.length = 0;
				const { result } = await upgradeMovie([file], incoming, queue);
				expect(result.success).toBe(true);
				const logged = warnings.filter(([, message]) =>
					String(message).startsWith('Import replaces a library file without knowing')
				);
				expect(logged.map(([data]) => data)).toEqual(
					reason
						? [expect.objectContaining({ files: [{ fileId: expect.any(String), reason }] })]
						: []
				);
			}
		);

		it('is probed in a pack only for its own episode', async () => {
			const { paths, files, filesOf } = await upgradeShow([
				{ old: 'unprobed', onDisk: ['ger'], new: ['eng'] },
				{ old: 'unprobed', onDisk: ['ger'], new: ['ger'] },
				{ old: 'unprobed', onDisk: null, new: ['eng'] }
			]);

			expect(filesOf(0)).toEqual(['Season 01/Old E01.mkv']);
			expect(files.find((file) => file.relativePath === filesOf(0)[0])!.mediaInfo).toMatchObject({
				audioLanguages: ['ger']
			});
			expect(probedPaths()).not.toContain(paths[1]);
			expect(await Promise.all(paths.map(exists))).toEqual([true, false, false]);
		});
	});

	describe('search for another release', () => {
		/** What the user is told about a refused movie import. */
		async function refuseMovie(
			movie: Partial<typeof movies.$inferInsert> = {},
			queue: QueueOverrides = {}
		) {
			return upgradeMovie([{ mediaInfo: german() }], ['eng'], queue, movie);
		}

		it('starts after the refusal is recorded', async () => {
			let statusAtSearch: string | undefined;
			searchForMovie.mockImplementation(async () => {
				const [row] = await testDb.db.select().from(downloadQueue);
				statusAtSearch = row.status;
				return { success: true };
			});
			const { movie, entries } = await refuseMovie();

			expect(searchForMovie).toHaveBeenCalledTimes(1);
			expect(searchForMovie).toHaveBeenCalledWith(
				expect.objectContaining({ movieId: movie.id, bypassMonitoring: false })
			);
			expect(statusAtSearch).toBe('failed');
			// The entry outlives the search, so it does not mention it.
			expect(entries[0].message).not.toContain('search was started');
		});

		it('starts after a mislabelled import that replaced nothing', async () => {
			const { result, row, history, movie } = await upgradeMovie(
				[],
				['eng'],
				{},
				{ hasFile: false }
			);

			expect(result.success).toBe(true);
			expect(row.status).toBe('imported');
			expect(searchForMovie).toHaveBeenCalledWith(expect.objectContaining({ movieId: movie.id }));
			const reason = `Release title claims German audio, but the imported audio is English${SKIP}${SEARCHED}`;
			expect(history[0].statusReason).toBe(reason);
			expect(publishImport).toHaveBeenCalledTimes(1);
			expect(publishImport.mock.calls[0][0]).toMatchObject({ note: reason });
		});

		it('searches the episodes of a mislabelled pack once and says so once', async () => {
			const { episodeIds, history } = await upgradeShow([
				{ old: german(), new: ['eng'] },
				{ old: null, new: ['eng'] },
				{ old: null, new: ['eng'] }
			]);

			expect(searchBulkEpisodes).toHaveBeenCalledTimes(1);
			const [ids, , options] = searchBulkEpisodes.mock.calls[0];
			expect([...ids].sort()).toEqual([...episodeIds].sort());
			expect(options).toEqual({ searchSource: 'automatic', requireMonitored: true });
			expect(history[0].statusReason).toContain('a new search was started');
			const [note, ...others] = publishImport.mock.calls.map(([params]) => params.note);
			expect(others).toEqual([undefined]);
			// The folder on the server is for the history only.
			expect(history[0].statusReason).toBe(`${note}; download folder kept: ${downloadDir}`);
		});

		it('still notifies about imported files when a later step fails', async () => {
			const markImported = vi
				.spyOn(getDownloadMonitor(), 'markImported')
				.mockRejectedValueOnce(new Error('database is locked'));
			await expect(
				upgradeShow([
					{ old: null, new: ['ger'] },
					{ old: null, new: ['ger'] }
				])
			).rejects.toThrow('database is locked');
			markImported.mockRestore();
			expect(publishImport).toHaveBeenCalledTimes(2);
		});

		it('searches the refused episode when the queue item names none', async () => {
			const { episodeIds } = await upgradeShow([{ old: german(), new: ['eng'] }], {
				episodeIds: null
			});
			expect(searchBulkEpisodes.mock.calls[0][0]).toEqual(episodeIds);
		});

		it('is limited to once per day and item', async () => {
			const first = await refuseMovie();
			await testDb.db.delete(downloadQueue);
			await testDb.db.delete(downloadHistory);
			await testDb.db.delete(blocklist);
			await addVideo('Test.Movie.2026.mkv');
			const { row } = await runImport('importMovie', {
				title: CLAIMING_MOVIE,
				movieId: first.movie.id
			});

			expect(searchForMovie).toHaveBeenCalledTimes(1);
			expect(row.errorMessage).toMatch(
				/; no new search: already searched again in the last 24 hours$/
			);
		});

		it.each<[string, Partial<typeof movies.$inferInsert>]>([
			['the movie is not monitored', { monitored: false }],
			['automatic search is paused for the movie', { autoSearchPaused: true }],
			// This refusal is the fifth failure in a row.
			['too many failed downloads in a row', { consecutiveFailureCount: 4 }]
		])('is stopped: %s', async (gate, movie) => {
			const { row, history, entries } = await refuseMovie(movie);
			expect(searchForMovie).not.toHaveBeenCalled();
			expect(row.errorMessage).toContain(`; no new search: ${gate}`);
			expect(history[0].statusReason).toBe(row.errorMessage);
			expect(entries).toHaveLength(1);
			expect(await testDb.db.select().from(deadDownloadSearches)).toHaveLength(0);
		});

		it('still runs for the fourth failure in a row', async () => {
			await refuseMovie({ consecutiveFailureCount: 3 });
			expect(searchForMovie).toHaveBeenCalledTimes(1);
		});

		it('is stopped while automatic search is paused globally', async () => {
			await testDb.db
				.insert(monitoringSettings)
				.values({ key: 'auto_search_globally_paused', value: 'true' });
			const { row } = await refuseMovie();
			expect(searchForMovie).not.toHaveBeenCalled();
			expect(row.errorMessage).toMatch(/; no new search: automatic search is paused$/);
		});

		it.each<[string, Partial<typeof episodes.$inferInsert>, QueueOverrides?]>([
			// Only a search the user started gets this far for such an episode.
			['the episodes are not monitored', { monitored: false }, { grabReason: 'manual' }],
			['automatic search is paused for the episodes', { autoSearchPaused: true }],
			['too many failed downloads in a row', { consecutiveFailureCount: 4 }]
		])('is stopped for a series: %s', async (gate, episode, queue = {}) => {
			const { row } = await upgradeShow([{ old: german(), new: ['eng'] }], queue, episode);
			expect(searchBulkEpisodes).not.toHaveBeenCalled();
			expect(row.errorMessage).toContain(`; no new search: ${gate}`);
		});

		it.each<[string, QueueOverrides]>([
			['the title claimed nothing', { title: HONEST_MOVIE }],
			['the user picked the release', { isAutomatic: false }]
		])('does not run when %s', async (_label, queue) => {
			const { history } = await refuseMovie({}, queue);
			expect(searchForMovie).not.toHaveBeenCalled();
			expect(history[0].statusReason).not.toContain('new search');
		});

		it.each([
			['imported', english()],
			['refused', german()]
		])('counts the audio of a file left alone: other file %s', async (outcome, old) => {
			// Episode 2 keeps its file, but its download has the promised language.
			const { filesOf, entries, row } = await upgradeShow([
				{ old, new: ['eng'] },
				{ old: english(), new: ['ger'], monitored: false }
			]);
			expect(filesOf(1)).toEqual(['Season 01/Old E02.mkv']);
			expect(entries.map((entry) => entry.reason)).not.toContain('bad_release');
			expect(row.status).toBe(outcome === 'refused' ? 'failed' : 'imported');
			if (outcome === 'refused') {
				expect(row.errorMessage).toMatch(/^Not imported: .*; 1 of 2 files not imported: /);
			}
			expect(searchBulkEpisodes).not.toHaveBeenCalled();
		});

		it('leaves an original-language claim alone without a language profile', async () => {
			await testDb.db.delete(languageSettings);
			const { result, history, entries } = await refuseMovie({ originalLanguage: 'de' });
			expect(result.success).toBe(true);
			expect(searchForMovie).not.toHaveBeenCalled();
			expect(entries).toHaveLength(0);
			expect(history[0].statusReason).toBeNull();
		});

		it('does not fail the import when the search fails', async () => {
			searchForMovie.mockRejectedValue(new Error('indexer unreachable'));
			const { result } = await upgradeMovie([], ['eng'], {}, { hasFile: false });
			expect(result.success).toBe(true);
		});
	});
});
