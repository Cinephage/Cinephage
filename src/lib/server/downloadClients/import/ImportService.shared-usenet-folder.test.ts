/**
 * After a move import the usenet source is deleted, because nothing seeds from
 * it. A client can report a folder that this download shares with others, or
 * one that belongs to the library, and all of its content used to go as well.
 *
 * Real import on real files; the client, the monitor and the probe are stubs.
 * The import deletes folders, so every path lies below the temporary folder
 * that each test gets for itself, see inWorkDir().
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodes,
	movieFiles,
	movies,
	rootFolders,
	seasons,
	series,
	settings
} from '#lib/server/db/schema.js';
import { relativeWithin } from '#lib/server/filesystem/path-within.js';
import { fileManagementSchema } from '#lib/validation/schemas.js';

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

const markFailed = vi.fn();
vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: {
		markImporting: vi.fn(async () => 'success'),
		markImported: vi.fn(),
		markFailed: (...args: unknown[]) => markFailed(...args)
	}
}));

/** The name the client reports for the job. */
let jobName: string | undefined;
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => [],
		getClientInstance: async () => ({
			getDownload: async () => ({ status: 'completed', canMoveFiles: true, name: jobName })
		})
	})
}));

const MEDIA_INFO = { videoCodec: 'hevc', width: 1920, height: 1080 };
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: { extractMediaInfo: async () => MEDIA_INFO }
}));

const overlapCheck = vi.hoisted(() => ({ fails: false }));
vi.mock('#lib/server/filesystem/root-folder-overlap.js', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('#lib/server/filesystem/root-folder-overlap.js')>();
	return {
		...actual,
		findOverlappingRootFolder: (...args: Parameters<typeof actual.findOverlappingRootFolder>) => {
			if (overlapCheck.fails) throw new Error('disk I/O error');
			return actual.findOverlappingRootFolder(...args);
		}
	};
});

/** A path whose stat fails as a network mount can: with something else than "not there". */
const staleMount = vi.hoisted(() => ({ path: null as string | null }));
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	return {
		...actual,
		stat: (async (path: Parameters<typeof actual.stat>[0], options?: object) => {
			if (path === staleMount.path) {
				throw Object.assign(new Error('ESTALE: stale file handle, stat'), { code: 'ESTALE' });
			}
			return actual.stat(path, options);
		}) as typeof actual.stat
	};
});

const { ImportService } = await import('./ImportService');
const { removeUsenetSource } = await import('#lib/server/music/usenet-source.js');
const { invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');

const MB = 1024 * 1024;
const CLIENT_ID = 'dc-shared-usenet';
const MOVIE_FOLDER = 'Example Movie (2020)';
const LIBRARY_FILE = `library/movies/${MOVIE_FOLDER}/Example Movie.mkv`;

type Kind = 'film' | 'episode';
const TITLES: Record<Kind, string> = {
	film: 'Example.Movie.2020.1080p.WEB-DL-GROUP',
	episode: 'Example.Show.S01E01.1080p.WEB-DL-GROUP'
};
/** Not in the library, and small enough not to keep the folder by its size. */
const OTHER_VIDEO: Record<Kind, string> = {
	film: 'Another.Movie.2019.1080p.WEB-DL-GROUP.mkv',
	episode: 'Another.Show.S07E09.1080p.WEB-DL-GROUP.mkv'
};

describe('ImportService and the source of a finished usenet download', () => {
	let workDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;
	let cleanupUsenetSource: MockInstance<(sourcePath: string) => Promise<void>>;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(downloadHistory).run();
		testDb.db.delete(settings).run();
		markFailed.mockReset();
		jobName = undefined;
		overlapCheck.fails = false;
		staleMount.path = null;

		workDir = await mkdtemp(join(tmpdir(), 'cinephage-shared-usenet-'));
		await useImportMode('move');
		await addRootFolder('rf-film', 'library/movies', 'movie');
		await addRootFolder('rf-episode', 'library/tv', 'tv');
		await addClient({ id: CLIENT_ID });

		ImportService.resetInstance();
		service = ImportService.getInstance();
		cleanupUsenetSource = vi.spyOn(
			service as unknown as { cleanupUsenetSource: (sourcePath: string) => Promise<void> },
			'cleanupUsenetSource'
		);
	});

	afterEach(async () => {
		await cleanupDone();
		cleanupUsenetSource.mockRestore();
		invalidateFileManagementCache();
		await rm(workDir, { recursive: true, force: true });
	});

	/** The import does not wait for the clean-up. */
	async function cleanupDone() {
		await Promise.all(cleanupUsenetSource.mock.results.map((call) => call.value));
	}

	/** Where a path of the test lies. Refuses to leave the folder of the test. */
	function inWorkDir(path: string): string {
		const target = join(workDir, path);
		if (relativeWithin(workDir, target) === null) throw new Error(`Outside the test: ${path}`);
		return target;
	}

	async function useImportMode(importMode: 'move' | 'copy' | 'symlink') {
		invalidateFileManagementCache();
		// No free-space floor, so the test does not depend on the disk it runs on.
		await setFileManagementSettings(
			fileManagementSchema.parse({ minimumFreeSpaceGb: 0, importMode })
		);
	}

	async function addRootFolder(id: string, path: string, mediaType: 'movie' | 'tv') {
		await mkdir(inWorkDir(path), { recursive: true });
		await testDb.db.insert(rootFolders).values({ id, name: id, path: inWorkDir(path), mediaType });
	}

	async function addClient(values: Partial<typeof downloadClients.$inferInsert>) {
		await testDb.db.insert(downloadClients).values({
			name: 'client',
			implementation: 'sabnzbd',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false,
			...values
		});
	}

	/** A sparse file: the size counts, the content does not. */
	async function addFile(path: string, sizeMb = 0) {
		await mkdir(dirname(inWorkDir(path)), { recursive: true });
		await writeFile(inWorkDir(path), 'x');
		if (sizeMb > 0) await truncate(inWorkDir(path), sizeMb * MB);
	}

	/** Everything below a folder, files and folders, or null when it is gone. */
	async function contentOf(path: string): Promise<string[] | null> {
		const entries = await readdir(inWorkDir(path), { recursive: true }).catch(() => null);
		return entries?.map((entry) => entry.split(sep).join('/')).sort() ?? null;
	}

	async function addMovie() {
		const [movie] = await testDb.db
			.insert(movies)
			.values({
				tmdbId: 7101,
				title: 'Example Movie',
				year: 2020,
				path: MOVIE_FOLDER,
				rootFolderId: 'rf-film',
				hasFile: false
			})
			.returning();
		return { movieId: movie.id };
	}

	/** The library has the very video of the download, so the import takes no file. */
	async function addMovieWithFile() {
		const media = await addMovie();
		await addFile(LIBRARY_FILE, 200);
		await testDb.db.insert(movieFiles).values({
			...media,
			relativePath: 'Example Movie.mkv',
			size: 200 * MB,
			mediaInfo: MEDIA_INFO
		});
		return media;
	}

	async function addShow() {
		const [show] = await testDb.db
			.insert(series)
			.values({
				tmdbId: 7102,
				title: 'Example Show',
				year: 2024,
				path: 'Example Show (2024)',
				rootFolderId: 'rf-episode',
				seasonFolder: true
			})
			.returning();
		await testDb.db.insert(seasons).values({ seriesId: show.id, seasonNumber: 1 });
		await testDb.db.insert(episodes).values({
			seriesId: show.id,
			seasonNumber: 1,
			episodeNumber: 1,
			title: 'Episode 1',
			hasFile: false
		});
		return { seriesId: show.id, seasonNumber: 1 };
	}

	/** Import what the client reports at `source`; returns the note in the history. */
	async function importFrom(
		kind: Kind,
		source: string,
		queue: Partial<typeof downloadQueue.$inferInsert> = {},
		media?: Awaited<ReturnType<typeof addMovie>>
	): Promise<string | null> {
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: CLIENT_ID,
			downloadId: `job-${id}`,
			title: TITLES[kind],
			protocol: 'usenet',
			status: 'completed',
			outputPath: inWorkDir(source),
			...(media ?? (await (kind === 'film' ? addMovie() : addShow()))),
			...queue
		});

		const result = await service.processImport(id);
		await cleanupDone();

		// Whatever happens to the source, the download counts as imported.
		expect(result).toMatchObject({ success: true });
		expect(result.importedFiles).toHaveLength(1);
		expect(markFailed).not.toHaveBeenCalled();
		const history = await testDb.db
			.select()
			.from(downloadHistory)
			.where(eq(downloadHistory.downloadId, `job-${id}`));
		expect(history).toHaveLength(1);
		expect(history[0].status).toBe('imported');
		return history[0].statusReason;
	}

	/** Another row of the queue, for some other download unless it has the same title. */
	async function addOtherDownload(
		path: string,
		status: string,
		title = 'Another.Release.1080p.WEB-DL-GROUP',
		protocol: 'usenet' | 'torrent' = 'usenet'
	) {
		await testDb.db.insert(downloadQueue).values({
			downloadClientId: CLIENT_ID,
			downloadId: `other-${randomUUID()}`,
			title,
			protocol,
			status,
			outputPath: inWorkDir(path)
		});
	}

	const kept = (path: string, reason: string) =>
		`download folder kept: ${inWorkDir(path)} (${reason})`;

	describe.each(['film', 'episode'] as const)('of a %s: keeps', (kind) => {
		const title = TITLES[kind];
		const video = `${title}.mkv`;
		const other = OTHER_VIDEO[kind];
		/** Named after the job, so that nothing but the rule under test keeps it. */
		const job = `downloads/complete/jobs/${title}`;

		it('a flat folder with the video of another download in it', async () => {
			await addFile(`downloads/complete/all/${video}`, 200);
			await addFile(`downloads/complete/all/${other}`, 90);
			await addFile('downloads/complete/all/notes.txt');

			const note = await importFrom(kind, 'downloads/complete/all');

			expect(await contentOf('downloads/complete/all')).toEqual([other, 'notes.txt'].sort());
			expect(note).toContain(
				kept(
					'downloads/complete/all',
					`it still holds ${other} and does not have the name of this download`
				)
			);
		});

		it.each(['Another.Release.srt', 'Another.Release.part01.rar', 'Another.Release'])(
			'a folder without the name of the job that still holds %s',
			async (left) => {
				await addFile(`downloads/complete/all/${video}`, 200);
				await addFile(`downloads/complete/all/${left}`);

				const note = await importFrom(kind, 'downloads/complete/all');

				expect(await contentOf('downloads/complete/all')).toEqual([left]);
				expect(note).toBe(
					kept(
						'downloads/complete/all',
						`it still holds ${left} and does not have the name of this download`
					)
				);
			}
		);

		it('a folder without the name of the job in which another one was just created', async () => {
			await addFile(`downloads/complete/all/${title}/${video}`, 200);
			await mkdir(inWorkDir('downloads/complete/all/Another.Release'), { recursive: true });

			const note = await importFrom(kind, 'downloads/complete/all');

			expect(await contentOf('downloads/complete/all')).toEqual(['Another.Release', title]);
			expect(note).toBe(
				kept(
					'downloads/complete/all',
					'it still holds Another.Release and does not have the name of this download'
				)
			);
		});

		it.each([
			{ name: 'is a library folder', root: job },
			{ name: 'lies in a library folder', root: 'downloads/complete/jobs' },
			{ name: 'contains a library folder', root: `${job}/shelf` }
		])('a folder that $name', async ({ root }) => {
			await addRootFolder('rf-overlap', root, 'movie');
			await addFile(`${job}/${video}`, 200);
			await addFile(`${job}/shelf/Kept Movie.mkv`, 20);

			const note = await importFrom(kind, job);

			expect(await contentOf(job)).toEqual(['shelf', 'shelf/Kept Movie.mkv']);
			expect(note).toBe(kept(job, 'it overlaps a library root folder'));
		});

		it.each([
			{
				name: 'own',
				values: kind === 'film' ? { movieCategory: 'Shelf' } : { tvCategory: 'Shelf' }
			},
			{ name: 'music', values: { categoryMap: { music: 'Shelf' } } }
		])('the folder of the $name category of any client', async ({ values }) => {
			await addClient({ id: 'dc-other', ...values });
			await addFile(`downloads/complete/shelf/${video}`, 200);

			const note = await importFrom(kind, 'downloads/complete/shelf');

			expect(await contentOf('downloads/complete/shelf')).toEqual([]);
			expect(note).toBe(
				kept('downloads/complete/shelf', 'it is the folder of a download client category')
			);
		});

		it('a folder that contains the folder of a category', async () => {
			// Nothing of another download is left that would keep it as well.
			await addFile(`downloads/complete/tv/${title}/${video}`, 200);

			const note = await importFrom(kind, 'downloads/complete');

			expect(await contentOf('downloads/complete')).toEqual(['tv', `tv/${title}`]);
			expect(note).toBe(
				kept('downloads/complete', 'it holds the folder of a download client category')
			);
		});

		it.each([
			{ name: 'is the download folder', values: () => ({ downloadPathLocal: inWorkDir(job) }) },
			{
				name: 'contains the download folder',
				values: () => ({ downloadPathLocal: inWorkDir(`${job}/complete`) })
			},
			{ name: 'is the temp folder', values: () => ({ tempPathLocal: inWorkDir(job) }) }
		])('a folder that $name of another client', async ({ values }) => {
			await addClient({ id: 'dc-other', ...values() });
			await addFile(`${job}/${video}`, 200);

			const note = await importFrom(kind, job);

			expect(await contentOf(job)).toEqual([]);
			expect(note).toBe(kept(job, 'it is a base folder of a download client'));
		});

		it.each([
			{ name: 'the same path', path: job, status: 'completed' },
			{ name: 'a file in it', path: `${job}/${other}`, status: 'completed' },
			{ name: 'a folder in it', path: `${job}/Other`, status: 'downloading' },
			{ name: 'the same path after a failure', path: job, status: 'failed' }
		])('a folder of which another download uses $name', async ({ path, status }) => {
			await addOtherDownload(path, status);
			await addFile(`${job}/${video}`, 200);
			await addFile(`${job}/${other}`, 90);

			const note = await importFrom(kind, job);

			expect(await contentOf(job)).toEqual([other]);
			expect(note).toContain(kept(job, 'another download in the queue uses it'));
		});

		it('a folder that a second download of the same release is using', async () => {
			await addOtherDownload(job, 'downloading', title);
			await addFile(`${job}/${video}`, 200);
			await addFile(`${job}/${other}`, 90);

			const note = await importFrom(kind, job);

			expect(await contentOf(job)).toEqual([other]);
			expect(note).toContain(kept(job, 'another download in the queue uses it'));
		});

		it('a folder that a failed torrent of the same title has on record', async () => {
			await addOtherDownload(job, 'failed', title, 'torrent');
			await addFile(`${job}/${video}`, 200);
			await addFile(`${job}/${other}`, 90);

			const note = await importFrom(kind, job);

			expect(await contentOf(job)).toEqual([other]);
			expect(note).toContain(kept(job, 'another download in the queue uses it'));
		});

		it('a folder with a DVD in it, and names it only once', async () => {
			await addFile(`downloads/complete/all/${video}`, 200);
			await addFile('downloads/complete/all/VIDEO_TS/VTS_01_1.VOB', 90);
			await addFile('downloads/complete/all/VIDEO_TS/VTS_01_2.VOB', 90);

			const note = await importFrom(kind, 'downloads/complete/all');

			expect(await contentOf('downloads/complete/all')).toHaveLength(3);
			expect(note).toContain('a DVD or disc image next to it was not imported');
			expect(note?.match(/download folder kept/g)).toHaveLength(1);
		});

		it('a folder that could not be checked, and still counts as imported', async () => {
			overlapCheck.fails = true;
			await addFile(`${job}/${video}`, 200);
			await addFile(`${job}/release.nfo`);

			const note = await importFrom(kind, job);

			expect(await contentOf(job)).toEqual(['release.nfo']);
			expect(note).toBe(kept(job, 'it could not be checked for other downloads'));
		});
	});

	it.each(['film', 'episode'] as const)(
		'of a %s: keeps what another download wrote after the folder was checked',
		async (kind) => {
			const folder = 'downloads/complete/all';
			await addFile(`${folder}/${TITLES[kind]}.mkv`, 200);
			await addFile(`${folder}/release.nfo`);
			const cleanup = Reflect.get(ImportService.prototype, 'cleanupUsenetSource') as (
				...args: unknown[]
			) => Promise<void>;
			cleanupUsenetSource.mockImplementationOnce(async (...args) => {
				await addFile(`${folder}/Another.Release/${OTHER_VIDEO[kind]}`, 90);
				await cleanup.apply(service, args);
			});

			await importFrom(kind, folder);

			expect(await contentOf(folder)).toEqual([
				'Another.Release',
				`Another.Release/${OTHER_VIDEO[kind]}`
			]);
		}
	);

	it('keeps a folder when the first look at it fails with more than "not there"', async () => {
		const folder = inWorkDir('downloads/complete/all');
		await addFile(`downloads/complete/all/${OTHER_VIDEO.film}`, 90);
		const [queueItem] = await testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: CLIENT_ID,
				downloadId: 'job-stale',
				title: TITLES.film,
				protocol: 'usenet',
				status: 'completed',
				outputPath: folder
			})
			.returning();
		const check = service as unknown as {
			describeSharedSource: (
				queueItem: typeof downloadQueue.$inferSelect,
				sourcePath: string,
				importedFiles: unknown[],
				jobName: string | undefined
			) => Promise<{ note?: string }>;
		};
		expect((await check.describeSharedSource(queueItem, folder, [], undefined)).note).toBe(
			kept(
				'downloads/complete/all',
				`it still holds ${OTHER_VIDEO.film} and does not have the name of this download`
			)
		);

		staleMount.path = folder;

		expect((await check.describeSharedSource(queueItem, folder, [], undefined)).note).toBe(
			kept('downloads/complete/all', 'it could not be checked for other downloads')
		);
	});

	it('keeps a library file that the client reports as the download', async () => {
		const note = await importFrom('film', LIBRARY_FILE, {}, await addMovieWithFile());

		expect(await contentOf(`library/movies/${MOVIE_FOLDER}`)).toEqual(['Example Movie.mkv']);
		expect(note).toBe(kept(LIBRARY_FILE, 'it overlaps a library root folder'));
	});

	// What a normal setup reports. These are the same with and without the rules above.
	describe.each(['film', 'episode'] as const)('of a %s: control, deletes', (kind) => {
		const title = TITLES[kind];
		const video = `${title}.mkv`;
		const category = `downloads/complete/${kind === 'film' ? 'movies' : 'tv'}`;

		beforeEach(async () => {
			// The next download, in a folder of its own beside this one.
			await addFile(`${category}/Next.Release-GROUP/${OTHER_VIDEO[kind]}`, 90);
			await addOtherDownload(`${category}/Next.Release-GROUP`, 'completed');
		});
		const next = ['Next.Release-GROUP', `Next.Release-GROUP/${OTHER_VIDEO[kind]}`];

		it('nothing beside the one file the client reports', async () => {
			await addFile(`${category}/${title}/${video}`, 200);
			await addFile(`${category}/${title}/release.nfo`);

			const note = await importFrom(kind, `${category}/${title}/${video}`);

			expect(await contentOf(category)).toEqual([title, `${title}/release.nfo`, ...next].sort());
			expect(note).toBeNull();
		});

		it('the folder of the job with its sample, its extras and all by-products', async () => {
			await addFile(`${category}/${title}/${video}`, 200);
			await addFile(`${category}/${title}/Sample/sample.mkv`, 20);
			await addFile(`${category}/${title}/Extras/Interview.mkv`, 60);
			await addFile(`${category}/${title}/Subs/English.srt`);
			await addFile(`${category}/${title}/release.nfo`);
			await addFile(`${category}/${title}/release.vol00+01.par2`);

			const note = await importFrom(kind, `${category}/${title}`);

			expect(await contentOf(category)).toEqual(next);
			expect(note).toBeNull();
		});

		it('the folder of the job when the folders of the client are configured', async () => {
			await testDb.db.update(downloadClients).set({
				downloadPathLocal: inWorkDir('downloads/complete'),
				tempPathLocal: inWorkDir('downloads/incomplete')
			});
			await addFile(`${category}/${title}/${video}`, 200);
			await addFile(`${category}/${title}/Sample/sample.mkv`, 20);

			const note = await importFrom(kind, `${category}/${title}`);

			expect(await contentOf(category)).toEqual(next);
			expect(note).toBeNull();
		});

		it('the folder of a job whose name was taken already', async () => {
			await addFile(`${category}/${title}/release.nfo`);
			await addFile(`${category}/${title}.1/${video}`, 200);
			await addFile(`${category}/${title}.1/Sample/sample.mkv`, 20);

			const note = await importFrom(kind, `${category}/${title}.1`);

			expect(await contentOf(category)).toEqual([title, `${title}/release.nfo`, ...next].sort());
			expect(note).toBeNull();
		});

		it('the folder of a job with characters the client replaced', async () => {
			const folder = `${category}/${title.replaceAll('.', '_')}_ Part Two_`;
			await addFile(`${folder}/${video}`, 200);
			await addFile(`${folder}/Sample/sample.mkv`, 20);

			const note = await importFrom(kind, folder, { title: `${title}: Part Two?` });

			expect(await contentOf(category)).toEqual(next);
			expect(note).toBeNull();
		});

		it('the folder of a job the client has under another name than the queue', async () => {
			jobName = 'Renamed by the user';
			await addFile(`${category}/${jobName}/${video}`, 200);
			await addFile(`${category}/${jobName}/Sample/sample.mkv`, 20);

			const note = await importFrom(kind, `${category}/${jobName}`);

			expect(await contentOf(category)).toEqual(next);
			expect(note).toBeNull();
		});

		it('only the inner folder when the client reports that one', async () => {
			await addFile(`${category}/${title}/inner/${video}`, 200);
			await addFile(`${category}/${title}/inner/Sample/sample.mkv`, 20);
			await addFile(`${category}/${title}/release.nfo`);

			const note = await importFrom(kind, `${category}/${title}/inner`);

			expect(await contentOf(category)).toEqual([title, `${title}/release.nfo`, ...next].sort());
			expect(note).toBeNull();
		});

		it('a folder with another name once only by-products are left in it', async () => {
			await addFile(`${category}/a1b2c3/inner/${video}`, 200);
			await addFile(`${category}/a1b2c3/inner/release.NFO`);
			await addFile(`${category}/a1b2c3/release.sfv`);

			const note = await importFrom(kind, `${category}/a1b2c3`);

			expect(await contentOf(category)).toEqual(next);
			expect(note).toBeNull();
		});

		it('the folder of a job after an earlier attempt at the same release failed', async () => {
			await addOtherDownload(`${category}/${title}`, 'failed', title);
			await addFile(`${category}/${title}/${video}`, 200);
			await addFile(`${category}/${title}/Sample/sample.mkv`, 20);

			const note = await importFrom(kind, `${category}/${title}`);

			expect(await contentOf(category)).toEqual(next);
			expect(note).toBeNull();
		});

		it.each(['imported', 'removed'])(
			'a folder that a download used which is %s by now',
			async (status) => {
				await addOtherDownload(`${category}/${title}`, status);
				await addFile(`${category}/${title}/${video}`, 200);

				const note = await importFrom(kind, `${category}/${title}`);

				expect(await contentOf(category)).toEqual(next);
				expect(note).toBeNull();
			}
		);
	});

	describe('of a film the library has already: control, deletes', () => {
		const folder = 'downloads/complete/movies/a1b2c3';

		it('the folder, whatever its name is, when it holds nothing but this film', async () => {
			await addFile(`${folder}/Example.Movie.mkv`, 200);

			const note = await importFrom('film', folder, {}, await addMovieWithFile());

			expect(await contentOf('downloads/complete/movies')).toEqual([]);
			expect(await contentOf(`library/movies/${MOVIE_FOLDER}`)).toEqual(['Example Movie.mkv']);
			expect(note).toBeNull();
		});

		it('the one file the client reports and nothing beside it', async () => {
			await addFile(`${folder}/Example.Movie.mkv`, 200);
			await addFile(`${folder}/Another.Movie.2019.mkv`, 90);

			const note = await importFrom(
				'film',
				`${folder}/Example.Movie.mkv`,
				{},
				await addMovieWithFile()
			);

			expect(await contentOf(folder)).toEqual(['Another.Movie.2019.mkv']);
			expect(note).toBeNull();
		});
	});

	it('control, deletes the folder of an album that is named like the film category', async () => {
		const album = 'downloads/complete/music/Movies';
		await addClient({ id: 'dc-album', implementation: 'nzbget' });
		await addFile(`${album}/album.nfo`);

		await removeUsenetSource(
			{
				id: 'dq-album',
				title: 'Movies',
				status: 'completed',
				protocol: 'usenet',
				outputPath: inWorkDir(album),
				downloadClientId: 'dc-album'
			},
			inWorkDir(album),
			[]
		);

		expect(await contentOf('downloads/complete/music')).toEqual([]);
	});

	describe.each(['film', 'episode'] as const)('of a %s: control, says nothing about', (kind) => {
		const video = `${TITLES[kind]}.mkv`;
		const flat = 'downloads/complete/all';

		it.each([
			{ name: 'a shared folder in copy mode', importMode: 'copy' as const, queue: {} },
			{ name: 'a shared folder in symlink mode', importMode: 'symlink' as const, queue: {} },
			{
				name: 'the shared folder of a torrent',
				importMode: 'move' as const,
				queue: { protocol: 'torrent' }
			}
		])('$name, where nothing is deleted', async ({ importMode, queue }) => {
			await useImportMode(importMode);
			await addFile(`${flat}/${video}`, 200);
			await addFile(`${flat}/release.txt`);

			const note = await importFrom(kind, flat, queue);

			const taken = importMode === 'move';
			expect(await contentOf(flat)).toEqual(
				(taken ? ['release.txt'] : [video, 'release.txt']).sort()
			);
			expect(note).toBeNull();
			expect(cleanupUsenetSource).not.toHaveBeenCalled();
		});
	});
});
