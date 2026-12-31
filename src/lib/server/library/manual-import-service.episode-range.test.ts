/**
 * One file that holds several episodes, picked by hand in the import wizard
 * (issue #994). Nothing in the file name says which episodes they are.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { parseRelease } from '#lib/server/indexers/parser/ReleaseParser.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const getSeason = vi.fn();
vi.mock('#lib/server/tmdb.js', () => ({ tmdb: { getSeason } }));

const { manualImportService } = await import('./manual-import-service.js');
const { manualImportSchema } = await import('#lib/validation/schemas.js');

const service = manualImportService as unknown as {
	resolveTvEpisodeMapping: (
		parsed: ReturnType<typeof parseRelease>,
		request: Record<string, unknown>,
		totalFiles: number,
		sourceFilePath: string
	) => { seasonNumber: number; episodeNumbers: number[] } | null;
	assertEpisodesExist: (tmdbId: number, season: number, numbers: number[]) => Promise<void>;
};

const episodesFor = (fileName: string, request: Record<string, unknown>) =>
	service.resolveTvEpisodeMapping(parseRelease(fileName), request, 1, `/in/${fileName}.mkv`)
		?.episodeNumbers;

describe('manual import of an episode range', () => {
	afterAll(() => destroyTestDb(testDb));

	it('takes every episode of the range, whatever the name says', () => {
		const range = { seasonNumber: 1, episodeNumber: 1, episodeEnd: 3 };
		expect(episodesFor('Sing Along', range)).toEqual([1, 2, 3]);
		expect(episodesFor('Sing Along S01E01', range)).toEqual([1, 2, 3]);
	});

	it('takes one episode when no end is given', () => {
		expect(episodesFor('Sing Along S01E01-E03', { seasonNumber: 1, episodeNumber: 2 })).toEqual([
			2
		]);
	});

	it('refuses episodes that do not exist', async () => {
		getSeason.mockResolvedValue({ episodes: [{ episode_number: 1 }, { episode_number: 2 }] });
		await expect(service.assertEpisodesExist(1, 1, [1, 2])).resolves.toBeUndefined();
		await expect(service.assertEpisodesExist(1, 1, [2, 3])).rejects.toThrow('no episode 3');
	});

	it.each([
		[{ episodeNumber: 3, episodeEnd: 1 }],
		[{ episodeEnd: 3 }],
		[{ episodeNumber: 1, episodeEnd: 99 }]
	])('rejects the request %o', (episodes) => {
		const result = manualImportSchema.safeParse({
			sourcePath: '/in',
			mediaType: 'tv',
			tmdbId: 1,
			importTarget: 'new',
			...episodes
		});
		expect(result.success).toBe(false);
	});
});
