import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, destroyTestDb } from '../../../test/db-helper.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { rootFolders } = await import('#lib/server/db/schema.js');
const { getRecycleBinUsage, measureRecycleBin, purgeAllRecycleBins, purgeRecycleBin } =
	await import('./recycle-bin.js');

const DAY_MS = 24 * 60 * 60 * 1000;

describe('recycle bin', () => {
	let root: string;

	afterAll(() => destroyTestDb(testDb));

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'cinephage-recycle-bin-'));
		testDb.db.delete(rootFolders).run();
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	async function trashed(relativePath: string, content = 'content'): Promise<string> {
		const path = join(root, '.trash', relativePath);
		await mkdir(join(path, '..'), { recursive: true });
		await writeFile(path, content);
		return path;
	}

	function inDays(days: number): Date {
		return new Date(Date.now() + days * DAY_MS);
	}

	it('keeps a file that entered the bin recently, however old the film file is', async () => {
		const file = await trashed('Film (1999)/Film.mkv');
		// A rename keeps the modification time of the file, here ten years old.
		await utimes(file, new Date('2016-01-01'), new Date('2016-01-01'));

		const result = await purgeRecycleBin(root, { olderThanDays: 7, now: inDays(6) });

		expect(result).toEqual({ files: 0, bytes: 0, errors: 0 });
		expect(existsSync(file)).toBe(true);
	});

	it('deletes a file past the retention and the folders it leaves empty', async () => {
		const file = await trashed('Film (1999)/Film.mkv', '12345');

		const result = await purgeRecycleBin(root, { olderThanDays: 7, now: inDays(8) });

		expect(result).toEqual({ files: 1, bytes: 5, errors: 0 });
		expect(existsSync(file)).toBe(false);
		expect(existsSync(join(root, '.trash', 'Film (1999)'))).toBe(false);
	});

	it('empties the bin whatever the age when no retention is given', async () => {
		await trashed('a.mkv', '123');
		await trashed('Show/Season 01/b.mkv', '45');

		expect(await measureRecycleBin(root)).toEqual({ files: 2, bytes: 5 });
		expect(await purgeRecycleBin(root, { olderThanDays: null })).toMatchObject({ files: 2 });
		expect(await measureRecycleBin(root)).toEqual({ files: 0, bytes: 0 });
	});

	it('never touches files outside the bin', async () => {
		const film = join(root, 'Film.mkv');
		await writeFile(film, 'film');
		await trashed('old.mkv');

		await purgeRecycleBin(root, { olderThanDays: null });

		expect(existsSync(film)).toBe(true);
	});

	it('does not follow a symbolic link out of the bin', async () => {
		const outside = join(root, 'Keep');
		await mkdir(outside);
		await writeFile(join(outside, 'film.mkv'), 'film');
		await trashed('a.mkv');
		try {
			await symlink(outside, join(root, '.trash', 'link'), 'junction');
		} catch {
			return; // Links need a privilege some Windows accounts lack.
		}

		await purgeRecycleBin(root, { olderThanDays: null });

		expect(existsSync(join(outside, 'film.mkv'))).toBe(true);
	});

	it('is quiet about a root folder without a bin', async () => {
		expect(await measureRecycleBin(root)).toEqual({ files: 0, bytes: 0 });
		expect(await purgeRecycleBin(root, { olderThanDays: 1 })).toEqual({
			files: 0,
			bytes: 0,
			errors: 0
		});
	});

	it('sums the writable root folders and leaves read-only ones alone', async () => {
		const readOnlyRoot = await mkdtemp(join(tmpdir(), 'cinephage-recycle-bin-ro-'));
		try {
			await trashed('a.mkv', '123');
			await mkdir(join(readOnlyRoot, '.trash'));
			await writeFile(join(readOnlyRoot, '.trash', 'b.mkv'), '4567');
			testDb.db
				.insert(rootFolders)
				.values([
					{ name: 'Films', path: root, mediaType: 'movie' },
					{ name: 'Mount', path: readOnlyRoot, mediaType: 'movie', readOnly: true }
				])
				.run();

			expect(await getRecycleBinUsage()).toEqual({ files: 1, bytes: 3 });
			expect(await purgeAllRecycleBins({ olderThanDays: null })).toMatchObject({ files: 1 });
			expect(existsSync(join(readOnlyRoot, '.trash', 'b.mkv'))).toBe(true);
		} finally {
			await rm(readOnlyRoot, { recursive: true, force: true });
		}
	});
});
