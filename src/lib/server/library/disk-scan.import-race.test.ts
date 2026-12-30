/**
 * A scan can meet the destination of an import while it is still being copied.
 * Such a file used to be listed as unmatched and to stay there after the
 * import had registered it (#1054).
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdir, mkdtemp, open, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';

import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';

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

const { diskScanService } = await import('./disk-scan.js');
const { ImportMode, transferFileWithMode } =
	await import('#lib/server/downloadClients/import/FileTransfer.js');
const { movies, movieFiles, rootFolders, unmatchedFiles } =
	await import('#lib/server/db/schema.js');

const scanRoots: string[] = [];

afterAll(async () => {
	await Promise.all(scanRoots.map((root) => rm(root, { recursive: true, force: true })));
	destroyTestDb(testDb);
});

describe('files of a running or finished import (#1054)', () => {
	const PARTIAL = 11 * 1024 * 1024;
	const COMPLETE = 12 * 1024 * 1024;
	let nextTmdbId = 940000;

	async function movieRoot() {
		const root = await mkdtemp(join(tmpdir(), 'cinephage-import-scan-'));
		scanRoots.push(root);
		const rootFolderId = randomUUID();
		await testDb.db.insert(rootFolders).values({
			id: rootFolderId,
			name: rootFolderId,
			path: root,
			mediaType: 'movie',
			blockedVideoExtensions: '[]'
		});
		return { root, rootFolderId };
	}

	const unmatchedPaths = (rootFolderId: string) =>
		testDb.db
			.select({ path: unmatchedFiles.path })
			.from(unmatchedFiles)
			.where(eq(unmatchedFiles.rootFolderId, rootFolderId))
			.all()
			.map((row) => row.path);

	async function addMovie(rootFolderId: string, folder: string) {
		const id = randomUUID();
		await testDb.db
			.insert(movies)
			.values({ id, tmdbId: nextTmdbId++, title: folder, path: folder, rootFolderId });
		return id;
	}

	it('drops a stale unmatched entry of a movie file that is tracked', async () => {
		const { root, rootFolderId } = await movieRoot();
		const movieId = await addMovie(rootFolderId, 'Copied (2026)');
		const path = join(root, 'Copied (2026)', 'Copied (2026).mkv');
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, '');
		await truncate(path, COMPLETE);
		await testDb.db
			.insert(movieFiles)
			.values({ movieId, relativePath: 'Copied (2026).mkv', size: COMPLETE });
		await testDb.db
			.insert(unmatchedFiles)
			.values({ path, rootFolderId, mediaType: 'movie', size: PARTIAL, reason: 'no_match' });

		const result = await diskScanService.scanRootFolder(rootFolderId);

		expect(result).toMatchObject({ success: true, filesRemoved: 0 });
		expect(unmatchedPaths(rootFolderId)).toEqual([]);
		expect(
			testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId)).all()
		).toHaveLength(1);
	});

	it('does not list a file whose import finished while the scan was running', async () => {
		const { root, rootFolderId } = await movieRoot();
		const movieId = await addMovie(rootFolderId, 'Raced (2026)');
		const path = join(root, 'Raced (2026)', 'Raced (2026).mkv');
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, '');
		await truncate(path, COMPLETE);

		// The first "processing" event comes after the walk saw the file and
		// before the scan writes its unmatched entries.
		const finishImport = (progress: { phase: string }) => {
			if (progress.phase !== 'processing') return;
			diskScanService.off('progress', finishImport);
			testDb.db
				.insert(movieFiles)
				.values({ movieId, relativePath: 'Raced (2026).mkv', size: COMPLETE })
				.run();
		};
		diskScanService.on('progress', finishImport);
		const result = await diskScanService.scanRootFolder(rootFolderId);

		expect(result.success).toBe(true);
		expect(
			testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId)).all()
		).toHaveLength(1);
		expect(unmatchedPaths(rootFolderId)).toEqual([]);
	});

	// The source is a named pipe, so the copy stays open until the test ends it.
	it.skipIf(process.platform === 'win32')(
		'leaves a file alone while it is copied and lists it once the copy is over',
		async () => {
			const { root, rootFolderId } = await movieRoot();
			const source = join(root, 'source.pipe');
			const path = join(root, 'Copying (2026)', 'Copying (2026).mkv');
			execFileSync('mkfifo', [source]);

			const copy = transferFileWithMode(source, path, { importMode: ImportMode.Copy });
			const pipe = await open(source, 'w');
			try {
				await pipe.writeFile(Buffer.alloc(PARTIAL, 1));
				await vi.waitFor(async () => expect((await stat(path)).size).toBe(PARTIAL));

				const during = await diskScanService.scanRootFolder(rootFolderId);
				expect(during).toMatchObject({ success: true, filesScanned: 1 });
				expect(unmatchedPaths(rootFolderId)).toEqual([]);
			} finally {
				await pipe.close();
			}
			expect((await copy).success).toBe(true);

			await diskScanService.scanRootFolder(rootFolderId);
			expect(unmatchedPaths(rootFolderId)).toEqual([path]);
		}
	);
});
