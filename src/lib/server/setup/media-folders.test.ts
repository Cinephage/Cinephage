import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { rootFolders } from '#lib/server/db/schema.js';

const testDb = createTestDb();
const stack = vi.hoisted(() => ({ mediaRoot: '' }));
const isPathAllowed = vi.hoisted(() => vi.fn(async () => true));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));
vi.mock('./stack-file.js', () => ({ readStackFile: async () => stack }));
vi.mock('#lib/server/filesystem/path-guard.js', () => ({
	isPathAllowed,
	invalidateRootFolderPathCache: vi.fn()
}));

const { createFolders, suggestFolders } = await import('./media-folders.js');

const suggestion = async (kind: string) =>
	(await suggestFolders()).find((entry) => entry.kind === kind);

describe('setup folders', () => {
	beforeEach(async () => {
		stack.mediaRoot = await mkdtemp(join(tmpdir(), 'cinephage-media-'));
		testDb.db.delete(rootFolders).run();
		isPathAllowed.mockResolvedValue(true);
	});
	afterEach(() => rm(stack.mediaRoot, { recursive: true, force: true }));
	afterAll(() => destroyTestDb(testDb));

	it('proposes the folders people already have, and new ones otherwise', async () => {
		await mkdir(join(stack.mediaRoot, 'Films'));
		await mkdir(join(stack.mediaRoot, 'Musique'));

		expect(await suggestion('movies')).toMatchObject({
			path: join(stack.mediaRoot, 'Films'),
			exists: true
		});
		expect(await suggestion('music')).toMatchObject({ exists: true, recommended: true });
		expect(await suggestion('series')).toMatchObject({
			path: join(stack.mediaRoot, 'tv'),
			exists: false,
			recommended: true
		});
		expect(await suggestion('anime-series')).toMatchObject({ recommended: false });
	});

	it('creates the folder on the disk and in the library, once', async () => {
		const path = join(stack.mediaRoot, 'movies');
		const request = [{ kind: 'movies' as const, path }];

		expect(await createFolders(request)).toEqual([{ kind: 'movies', path, success: true }]);
		expect((await stat(path)).isDirectory()).toBe(true);
		expect(await suggestion('movies')).toMatchObject({ configured: true, path });

		expect(await createFolders(request)).toEqual([{ kind: 'movies', path, success: true }]);
		expect(testDb.db.select().from(rootFolders).all()).toHaveLength(1);
	});

	it('monitors what it finds unless told otherwise', async () => {
		await createFolders([
			{ kind: 'movies', path: join(stack.mediaRoot, 'movies') },
			{ kind: 'series', path: join(stack.mediaRoot, 'tv'), monitorFound: false }
		]);
		const saved = testDb.db.select().from(rootFolders).all();
		expect(saved.find((folder) => folder.mediaType === 'movie')?.defaultMonitored).toBe(true);
		expect(saved.find((folder) => folder.mediaType === 'tv')?.defaultMonitored).toBe(false);
	});

	it('refuses a folder inside another one and keeps the rest', async () => {
		const movies = join(stack.mediaRoot, 'movies');
		const results = await createFolders([
			{ kind: 'movies', path: movies },
			{ kind: 'series', path: join(movies, 'tv') },
			{ kind: 'music', path: join(stack.mediaRoot, 'music') }
		]);
		expect(results.map(({ success, error }) => ({ success, error }))).toEqual([
			{ success: true, error: undefined },
			{ success: false, error: 'overlap' },
			{ success: true, error: undefined }
		]);
	});

	it('creates nothing outside the allowed places', async () => {
		isPathAllowed.mockResolvedValue(false);
		const path = join(stack.mediaRoot, 'secret');
		expect(await createFolders([{ kind: 'movies', path }])).toEqual([
			{ kind: 'movies', path, success: false, error: 'forbidden' }
		]);
		await expect(stat(path)).rejects.toThrow();
	});
});
