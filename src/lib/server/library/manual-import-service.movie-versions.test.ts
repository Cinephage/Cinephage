/**
 * A manual import writes to the path the naming format gives. For a movie that
 * keeps several resolutions, that path may belong to another version.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper';
import { movieFiles, movies, rootFolders } from '#lib/server/db/schema.js';
import type { MediaNamingInfo, NamingService } from './naming/NamingService.js';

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

const { manualImportService } = await import('./manual-import-service.js');
const { RenamePreviewService } = await import('./naming/RenamePreviewService.js');
const { namingSettingsService } = await import('./naming/NamingSettingsService.js');

type VersionFiles = (typeof movieFiles.$inferSelect)[] | undefined;

const service = manualImportService as unknown as {
	namingService: NamingService;
	resolveMovieContext: (request: Record<string, unknown>) => Promise<{
		rootFolder: { path: string };
		folderName: string;
		namingInfoBase: MediaNamingInfo;
		versionFiles?: VersionFiles;
	}>;
	buildMovieDestinationPath: (
		root: string,
		folder: string,
		info: MediaNamingInfo,
		extension: string,
		versionFiles?: VersionFiles
	) => string;
};

let rootPath: string;

function addMovie(desiredQualities: ('2160p' | '1080p')[] | null) {
	testDb.db
		.insert(rootFolders)
		.values({ id: 'root', name: 'Movies', path: rootPath, mediaType: 'movie' })
		.run();
	testDb.db
		.insert(movies)
		.values({
			id: 'mo',
			tmdbId: 7,
			title: 'Movie',
			year: 2020,
			path: 'Movie (2020)',
			rootFolderId: 'root',
			hasFile: true,
			desiredQualities
		})
		.run();
	addFile('uhd', 'Movie (2020)-GROUP.mkv', '2160p');
}

function addFile(id: string, relativePath: string, resolution: string) {
	testDb.db
		.insert(movieFiles)
		.values({ id, movieId: 'mo', relativePath, releaseGroup: 'GROUP', quality: { resolution } })
		.run();
	writeFileSync(join(rootPath, 'Movie (2020)', relativePath), id);
}

async function destination(resolution: string) {
	const context = await service.resolveMovieContext({ importTarget: 'existing', tmdbId: 7 });
	return basename(
		service.buildMovieDestinationPath(
			context.rootFolder.path,
			context.folderName,
			{ ...context.namingInfoBase, resolution, releaseGroup: 'GROUP' },
			'.mkv',
			context.versionFiles
		)
	);
}

beforeEach(async () => {
	clearTestDb(testDb);
	rootPath = mkdtempSync(join(tmpdir(), 'cinephage-manual-versions-'));
	mkdirSync(join(rootPath, 'Movie (2020)'));
	const config = await namingSettingsService.updateConfig({
		movieFolderFormat: '{Title} ({Year})',
		movieFileFormat: '{Title} ({Year}){-{ReleaseGroup}}'
	});
	service.namingService.updateConfig(config);
});

afterEach(() => rmSync(rootPath, { recursive: true, force: true }));

afterAll(() => destroyTestDb(testDb));

describe('versions of a movie with one name', () => {
	it('gives a manually imported version a name of its own', async () => {
		addMovie(['2160p', '1080p']);

		expect(await destination('1080p')).toBe('Movie (2020)-GROUP - 1080p.mkv');
		expect(await destination('2160p')).toBe('Movie (2020)-GROUP.mkv');
	});

	it('changes no name for a movie that keeps one resolution', async () => {
		addMovie(null);

		expect(await destination('1080p')).toBe('Movie (2020)-GROUP.mkv');
	});

	it('does not offer to rename a version onto the other one', async () => {
		addMovie(['2160p', '1080p']);
		addFile('hd', 'Movie (2020)-GROUP - 1080p.mkv', '1080p');

		const preview = await new RenamePreviewService().previewMovie('mo');

		expect(preview).toMatchObject({ totalWillChange: 0, totalCollisions: 0, totalErrors: 0 });
		expect(preview.totalAlreadyCorrect).toBe(2);
	});
});
