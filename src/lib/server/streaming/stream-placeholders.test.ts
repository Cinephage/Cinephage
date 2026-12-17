/**
 * Stream placeholder lifecycle against the real test DB with the .strm writer
 * stubbed to write into a disposable checkout scratch root (.test-tmp-sp/).
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper';
import {
	movies,
	movieFiles,
	series,
	episodes,
	episodeFiles,
	rootFolders
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis(),
	fatal: vi.fn(),
	trace: vi.fn()
}));
vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger),
	createRequestLogger: vi.fn(() => mockLogger),
	runWithLogContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn())
}));

vi.mock('#lib/server/library/LibraryMediaEvents.js', () => ({
	libraryMediaEvents: { emitMovieUpdated: vi.fn(), emitSeriesUpdated: vi.fn() }
}));
vi.mock('#lib/server/settings/file-management.js', () => ({
	getFileManagementSettings: vi.fn(async () => ({ recycleEnabled: false }))
}));
vi.mock('#lib/server/downloadClients/import/FileTransfer.js', () => ({
	deletePhysicalFile: vi.fn(async (filePath: string) => {
		const { unlinkSync } = await import('node:fs');
		unlinkSync(filePath);
	})
}));
vi.mock('#lib/server/auth/index.js', () => ({
	getOwnerStreamingApiKey: vi.fn(async () => 'test-stream-key')
}));
vi.mock('#lib/server/cinephage/settings/CinephageSettingsService.js', () => ({
	getCinephageSettingsService: vi.fn(() => ({
		getModuleConfig: vi.fn(async () => ({ enabled: true, settings: {} }))
	}))
}));
vi.mock('./settings.js', () => ({
	getStreamingBaseUrl: vi.fn(async () => 'http://host:3000'),
	getStreamingIndexerSettings: vi.fn(async () => ({ baseUrl: 'http://host:3000' }))
}));
vi.mock('./StrmService.js', () => ({
	strmService: { createStrmFile: vi.fn() }
}));

const { strmService } = await import('./StrmService.js');
const {
	createMoviePlaceholder,
	createMovieStreamFile,
	createEpisodePlaceholders,
	createEpisodeStreamFiles,
	removeMoviePlaceholders,
	removeEpisodePlaceholders,
	isStreamPlaceholderAvailable
} = await import('./stream-placeholders.js');

// Own scratch root: .test-tmp is shared with other suites that rm the whole dir.
const tmpRoot = join(
	process.cwd(),
	'.test-tmp-sp',
	`stream-placeholders-${randomUUID().slice(0, 8)}`
);
const moviesRoot = join(tmpRoot, 'movies');
const tvRoot = join(tmpRoot, 'tv');

function mockStrmWriter() {
	vi.mocked(strmService.createStrmFile).mockImplementation(async (options) => {
		const filePath =
			options.mediaType === 'movie'
				? join(moviesRoot, 'Movie (2023)', 'Movie (2023) - Streaming.strm')
				: join(
						tvRoot,
						'Show',
						`Show - S${String(options.season).padStart(2, '0')}E${String(options.episode).padStart(2, '0')} - Streaming.strm`
					);
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(
			filePath,
			`http://host:3000/api/streaming/session/movie/${options.tmdbId}?api_key=k`
		);
		return { success: true, filePath };
	});
}

beforeEach(async () => {
	mockStrmWriter();
	vi.mocked(strmService.createStrmFile).mockClear();
});

afterAll(() => {
	rmSync(tmpRoot, { recursive: true, force: true });
	destroyTestDb(testDb);
});

async function seedMovie(hasRealFile = false) {
	testDb.db.delete(movieFiles).run();
	testDb.db.delete(movies).run();
	testDb.db.delete(rootFolders).run();
	mkdirSync(moviesRoot, { recursive: true });
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rf-movie', name: 'Movies', path: moviesRoot, mediaType: 'movie' })
		.run();
	testDb.db
		.insert(movies)
		.values({
			id: 'm1',
			tmdbId: 603,
			title: 'Movie',
			path: 'Movie (2023)',
			rootFolderId: 'rf-movie',
			hasFile: hasRealFile
		})
		.run();
	if (hasRealFile) {
		testDb.db
			.insert(movieFiles)
			.values({ id: 'real', movieId: 'm1', relativePath: 'Movie.mkv', size: 10 })
			.run();
	}
}

async function seedSeries() {
	testDb.db.delete(episodeFiles).run();
	testDb.db.delete(episodes).run();
	testDb.db.delete(series).run();
	testDb.db.delete(movies).run();
	testDb.db.delete(rootFolders).run();
	mkdirSync(tvRoot, { recursive: true });
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rf-tv', name: 'TV', path: tvRoot, mediaType: 'tv' })
		.run();
	testDb.db
		.insert(series)
		.values({ id: 's1', tmdbId: 1396, title: 'Show', path: 'Show', rootFolderId: 'rf-tv' })
		.run();
	testDb.db
		.insert(episodes)
		.values([
			{ id: 'e1', seriesId: 's1', seasonNumber: 1, episodeNumber: 1, airDate: '2020-01-01' },
			{ id: 'e2', seriesId: 's1', seasonNumber: 1, episodeNumber: 2, airDate: '2020-01-08' },
			{ id: 'e3', seriesId: 's1', seasonNumber: 1, episodeNumber: 3, airDate: '2099-01-01' },
			{ id: 'e4', seriesId: 's1', seasonNumber: 2, episodeNumber: 1, airDate: '2021-01-01' }
		])
		.run();
}

describe('movie placeholder', () => {
	it('writes a .strm row marked as a placeholder and keeps has_file false', async () => {
		await seedMovie();
		const result = await createMoviePlaceholder('m1');
		expect(result.written).toBe(true);
		expect(result.count).toBe(1);

		const rows = testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, 'm1')).all();
		expect(rows).toHaveLength(1);
		expect(rows[0].isPlaceholder).toBe(true);
		expect(rows[0].relativePath).toBe('Movie (2023) - Streaming.strm');
		expect(rows[0].quality?.source).toBe('Streaming');
		expect(existsSync(join(moviesRoot, 'Movie (2023)', rows[0].relativePath))).toBe(true);

		const [movie] = testDb.db.select().from(movies).where(eq(movies.id, 'm1')).all();
		expect(movie.hasFile).toBe(false);
	});

	it('is idempotent and skips a movie that already has a file', async () => {
		await seedMovie();
		await createMoviePlaceholder('m1');
		const second = await createMoviePlaceholder('m1');
		expect(second.written).toBe(false);
		expect(second.reason).toMatch(/already exists/i);
		expect(testDb.db.select().from(movieFiles).all()).toHaveLength(1);

		await seedMovie(true);
		const withReal = await createMoviePlaceholder('m1');
		expect(withReal.written).toBe(false);
		expect(withReal.reason).toMatch(/already has a file/i);
	});

	it('removes the placeholder row and file', async () => {
		await seedMovie();
		const { filePath } = await createMoviePlaceholder('m1');
		expect(existsSync(filePath!)).toBe(true);
		const removed = await removeMoviePlaceholders('m1');
		expect(removed).toBe(1);
		expect(existsSync(filePath!)).toBe(false);
		expect(testDb.db.select().from(movieFiles).all()).toHaveLength(0);
	});

	it('upgrades an existing placeholder to a permanent stream file in place', async () => {
		await seedMovie();
		const placeholder = await createMoviePlaceholder('m1');
		expect(placeholder.written).toBe(true);

		const upgraded = await createMovieStreamFile('m1');
		expect(upgraded.written).toBe(true);
		expect(upgraded.count).toBe(1);
		expect(upgraded.fileId).toBe(placeholder.fileId);

		const rows = testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, 'm1')).all();
		expect(rows).toHaveLength(1);
		expect(rows[0].isPlaceholder).toBe(false);
		const [movie] = testDb.db.select().from(movies).where(eq(movies.id, 'm1')).all();
		expect(movie.hasFile).toBe(true);
		// A second permanent write is a no-op that reports the existing file.
		const again = await createMovieStreamFile('m1');
		expect(again.written).toBe(false);
		expect(again.fileId).toBe(placeholder.fileId);
	});
});

describe('episode placeholders', () => {
	it('writes aired episodes in scope only and skips the future one', async () => {
		await seedSeries();
		const result = await createEpisodePlaceholders('s1', { seasons: [1] });
		expect(result.count).toBe(2);

		const files = testDb.db.select().from(episodeFiles).all();
		expect(files).toHaveLength(2);
		expect(files.every((f) => f.isPlaceholder)).toBe(true);
		expect(
			files
				.map((f) => f.episodeIds)
				.flat()
				.sort()
		).toEqual(['e1', 'e2']);
		const eps = testDb.db.select().from(episodes).all();
		expect(eps.every((e) => e.hasFile === false)).toBe(true);

		const again = await createEpisodePlaceholders('s1', { seasons: [1] });
		expect(again.written).toBe(false);
	});

	it('supports the all-scope and explicit episode picks', async () => {
		await seedSeries();
		const explicit = await createEpisodePlaceholders('s1', {
			episodes: [{ seasonNumber: 2, episodeNumber: 1 }]
		});
		expect(explicit.count).toBe(1);
		const all = await createEpisodePlaceholders('s1', { all: true });
		expect(all.count).toBe(2);
	});

	it('upgrades existing episode placeholders to permanent stream files', async () => {
		await seedSeries();
		const placeholders = await createEpisodePlaceholders('s1', { seasons: [1] });
		expect(placeholders.written).toBe(true);
		expect(placeholders.count).toBe(2);

		const upgraded = await createEpisodeStreamFiles('s1', { seasons: [1] });
		expect(upgraded.written).toBe(true);
		expect(upgraded.count).toBe(2);
		const files = testDb.db.select().from(episodeFiles).all();
		expect(files).toHaveLength(2);
		expect(files.every((f) => !f.isPlaceholder)).toBe(true);
		const eps = testDb.db.select().from(episodes).all();
		expect(eps.find((e) => e.id === 'e1')?.hasFile).toBe(true);
		expect(eps.find((e) => e.id === 'e2')?.hasFile).toBe(true);
		expect(eps.find((e) => e.id === 'e3')?.hasFile ?? false).toBe(false);
		// A second permanent pass finds everything covered and is a no-op.
		const again = await createEpisodeStreamFiles('s1', { seasons: [1] });
		expect(again.written).toBe(false);
	});

	it('removes scoped placeholders and leaves others in place', async () => {
		await seedSeries();
		await createEpisodePlaceholders('s1', { all: true });
		const removed = await removeEpisodePlaceholders('s1', { seasons: [1] });
		expect(removed).toBe(2);
		const remaining = testDb.db.select().from(episodeFiles).all();
		expect(remaining).toHaveLength(1);
		expect(remaining[0].episodeIds).toEqual(['e4']);

		const rest = await removeEpisodePlaceholders('s1', { all: true });
		expect(rest).toBe(1);
		expect(testDb.db.select().from(episodeFiles).all()).toHaveLength(0);
	});
});

describe('availability', () => {
	it('reports available when the module, address and key are present', async () => {
		expect(await isStreamPlaceholderAvailable()).toBe(true);
	});
});
