/**
 * An import interrupted between registering the new file and removing the old
 * one is finished at the next start, from the import journal.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	episodeFiles,
	importOperations,
	movieFiles,
	movies,
	rootFolders,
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

const { ImportService } = await import('./ImportService');

describe('ImportService start after an interrupted import', () => {
	let rootDir: string;

	beforeEach(() => {
		clearTestDb(testDb);
		testDb.db.delete(importOperations).run();
		rootDir = mkdtempSync(join(tmpdir(), 'cinephage-recovery-'));
		ImportService.resetInstance();
	});

	afterEach(() => {
		ImportService.resetInstance();
		rmSync(rootDir, { recursive: true, force: true });
	});

	function file(...segments: string[]): string {
		const path = join(rootDir, ...segments);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, 'video bytes');
		return path;
	}

	function addMovie() {
		const movieId = randomUUID();
		const rootFolderId = randomUUID();
		testDb.db
			.insert(rootFolders)
			.values({ id: rootFolderId, name: 'Movies', path: rootDir, mediaType: 'movie' })
			.run();
		testDb.db
			.insert(movies)
			.values({ id: movieId, tmdbId: 1, title: 'Film', path: 'Film (2024)', rootFolderId })
			.run();
		return movieId;
	}

	const journal = () => testDb.db.select().from(importOperations).all();

	it('removes the replaced movie file and its record, and closes the journal', () => {
		const movieId = addMovie();
		testDb.db
			.insert(movieFiles)
			.values([
				{ id: 'old', movieId, relativePath: 'old.mkv' },
				{ id: 'new', movieId, relativePath: 'new.mkv' }
			])
			.run();
		const oldPath = file('Film (2024)', 'old.mkv');
		const newPath = file('Film (2024)', 'new.mkv');
		testDb.db
			.insert(importOperations)
			.values({
				mediaType: 'movie',
				movieId,
				destinationPath: newPath,
				newFileId: 'new',
				pendingOldFileIds: ['old'],
				status: 'registered'
			})
			.run();

		ImportService.getInstance().start();

		expect(existsSync(oldPath)).toBe(false);
		expect(existsSync(newPath)).toBe(true);
		expect(
			testDb.db
				.select()
				.from(movieFiles)
				.all()
				.map(({ id }) => id)
		).toEqual(['new']);
		expect(journal()).toMatchObject([{ status: 'completed', failedOldFileIds: null }]);
	});

	it('removes the replaced episode file and its record', () => {
		const seriesId = randomUUID();
		const rootFolderId = randomUUID();
		testDb.db
			.insert(rootFolders)
			.values({ id: rootFolderId, name: 'TV', path: rootDir, mediaType: 'tv' })
			.run();
		testDb.db
			.insert(series)
			.values({ id: seriesId, tmdbId: 2, title: 'Show', path: 'Show', rootFolderId })
			.run();
		testDb.db
			.insert(episodeFiles)
			.values({ id: 'old', seriesId, seasonNumber: 1, episodeIds: [], relativePath: 'old.mkv' })
			.run();
		const oldPath = file('Show', 'old.mkv');
		testDb.db
			.insert(importOperations)
			.values({
				mediaType: 'episode',
				seriesId,
				destinationPath: join(rootDir, 'Show', 'new.mkv'),
				pendingOldFileIds: ['old'],
				status: 'registered'
			})
			.run();

		ImportService.getInstance().start();

		expect(existsSync(oldPath)).toBe(false);
		expect(testDb.db.select().from(episodeFiles).all()).toEqual([]);
		expect(journal()).toMatchObject([{ status: 'completed' }]);
	});

	it('keeps the old file when its replacement is gone', () => {
		const movieId = addMovie();
		testDb.db.insert(movieFiles).values({ id: 'old', movieId, relativePath: 'old.mkv' }).run();
		const oldPath = file('Film (2024)', 'old.mkv');
		testDb.db
			.insert(importOperations)
			.values({
				mediaType: 'movie',
				movieId,
				destinationPath: join(rootDir, 'Film (2024)', 'new.mkv'),
				newFileId: 'gone',
				pendingOldFileIds: ['old'],
				status: 'registered'
			})
			.run();

		ImportService.getInstance().start();

		expect(existsSync(oldPath)).toBe(true);
		expect(journal()).toMatchObject([{ status: 'recovery_required' }]);
	});

	it('flags an import that never got to register its file', () => {
		testDb.db
			.insert(importOperations)
			.values({ mediaType: 'movie', destinationPath: '/library/new.mkv', status: 'staged' })
			.run();

		ImportService.getInstance().start();

		expect(journal()).toMatchObject([{ status: 'recovery_required' }]);
	});
});
