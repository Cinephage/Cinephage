import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../test/db-helper';
import {
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	rootFolders,
	seasons,
	series,
	subtitles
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

const { ImportService } = await import('#lib/server/downloadClients/import/ImportService.js');
const { StreamingHandler } = await import('#lib/server/downloads/handlers/StreamingHandler.js');
const { LanguageProfileService } = await import('./services/LanguageProfileService');

const WANTS_ENGLISH = [{ tag: 'en', variant: 'regular' as const, accessibility: 'any' as const }];

describe('subtitles of a removed video', () => {
	let rootDir: string;
	let rootFolderId: string;
	let folder: string;
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		rootDir = await mkdtemp(join(tmpdir(), 'cinephage-removed-subs-'));
		rootFolderId = randomUUID();
		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	function writeFiles(...names: string[]) {
		mkdirSync(folder, { recursive: true });
		for (const name of names) writeFileSync(join(folder, name), name);
	}

	/** A movie whose first file is about to be removed. */
	async function seedMovie(...videos: string[]) {
		folder = join(rootDir, 'Movie (2024)');
		await testDb.db
			.insert(rootFolders)
			.values({ id: rootFolderId, name: 'Movies', path: rootDir, mediaType: 'movie' });
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 1,
			title: 'Movie',
			path: 'Movie (2024)',
			rootFolderId,
			hasFile: true,
			subtitleRequirementsOverride: WANTS_ENGLISH
		});
		const files = videos.map((relativePath) => ({ id: randomUUID(), movieId, relativePath }));
		await testDb.db.insert(movieFiles).values(files);
		writeFiles(...videos);
		return { movieId, oldFileId: files[0].id };
	}

	/** An episode whose first file, the one with subtitles, is about to be removed. */
	async function seedEpisode() {
		folder = join(rootDir, 'Show', 'Season 01');
		await testDb.db
			.insert(rootFolders)
			.values({ id: rootFolderId, name: 'TV', path: rootDir, mediaType: 'tv' });
		const seriesId = randomUUID();
		await testDb.db
			.insert(series)
			.values({ id: seriesId, tmdbId: 2, title: 'Show', path: 'Show', rootFolderId });
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const [episode] = await testDb.db
			.insert(episodes)
			.values({
				seriesId,
				seasonNumber: 1,
				episodeNumber: 1,
				hasFile: true,
				subtitleRequirementsOverride: WANTS_ENGLISH
			})
			.returning();
		const files = ['Show S01E01 [1080p].mkv', 'Show S01E01 [2160p].mkv'].map((name) => ({
			id: randomUUID(),
			seriesId,
			seasonNumber: 1,
			episodeIds: [episode.id],
			relativePath: `Season 01/${name}`
		}));
		await testDb.db.insert(episodeFiles).values(files);
		writeFiles('Show S01E01 [1080p].mkv', 'Show S01E01 [2160p].mkv', 'Show S01E01 [1080p].en.srt');
		await testDb.db.insert(subtitles).values({
			episodeId: episode.id,
			relativePath: 'Show S01E01 [1080p].en.srt',
			language: 'en',
			format: 'srt'
		});
		return { seriesId, episodeId: episode.id, files };
	}

	it('are removed with it, so the replacement is reported as missing them', async () => {
		const { movieId, oldFileId } = await seedMovie('Movie [1080p].mkv', 'Movie [2160p].mkv');
		writeFiles(
			'Movie [1080p].en.srt',
			'Movie [1080p].en.forced.2.srt',
			'Movie [1080p].es-419.srt',
			'Movie [1080p].English.SDH.ass',
			'Movie [1080p].idx'
		);
		await testDb.db.insert(subtitles).values({
			movieId,
			movieFileId: oldFileId,
			relativePath: 'Movie [1080p].en.srt',
			language: 'en',
			format: 'srt'
		});
		const status = () => LanguageProfileService.getInstance().getMovieSubtitleStatus(movieId);
		expect((await status()).satisfied).toBe(true);

		await service.deleteMovieFile(oldFileId, movieId, false);

		expect(readdirSync(folder)).toEqual(['Movie [2160p].mkv']);
		expect(await testDb.db.select().from(subtitles)).toHaveLength(0);
		expect((await status()).satisfied).toBe(false);
	});

	it('go to the recycle bin when it is enabled', async () => {
		const { movieId, oldFileId } = await seedMovie('Movie [1080p].mkv');
		writeFiles('Movie [1080p].en.srt');

		await service.deleteMovieFile(oldFileId, movieId, true);

		expect(readdirSync(folder)).toEqual([]);
		const recycled = readdirSync(rootDir, { recursive: true }).map(String);
		expect(
			recycled.some((path) => path.includes('Movie [1080p].en') && path.endsWith('.srt'))
		).toBe(true);
	});

	it.each([
		['another video', 'Movie [2160p].mkv', 'Movie [2160p].en.srt'],
		['a video with a longer name', 'Movie [1080p].Extended.mkv', 'Movie [1080p].Extended.en.srt'],
		['the same name in another container', 'Movie [1080p].mp4', 'Movie [1080p].en.srt'],
		['another release', 'New.mkv', 'Movie [1080p].2160p.WEB-GRP.en.srt'],
		['a release named without a resolution', 'New.mkv', 'Movie [1080p].WEB-GRP.en.srt'],
		['a title that goes on', 'New.mkv', 'Movie [1080p] 2.en.srt']
	])('are kept when they belong to %s', async (_owner, video, subtitle) => {
		const { movieId, oldFileId } = await seedMovie('Movie [1080p].mkv', video);
		writeFiles(subtitle);
		await testDb.db
			.insert(subtitles)
			.values({ movieId, relativePath: subtitle, language: 'en', format: 'srt' });

		await service.deleteMovieFile(oldFileId, movieId, false);

		expect(readdirSync(folder)).toContain(subtitle);
		expect(await testDb.db.select().from(subtitles)).toHaveLength(1);
	});

	it('keep their row when they cannot be removed, without failing the rest', async () => {
		const { movieId, oldFileId } = await seedMovie('Movie [1080p].mkv');
		// A directory in place of the file makes the deletion fail.
		mkdirSync(join(folder, 'Movie [1080p].en.srt'));
		writeFiles('Movie [1080p].fr.srt');
		await testDb.db.insert(subtitles).values(
			['en', 'fr'].map((language) => ({
				movieId,
				relativePath: `Movie [1080p].${language}.srt`,
				language,
				format: 'srt'
			}))
		);

		const result = await service.deleteMovieFile(oldFileId, movieId, false);

		expect(result.success).toBe(true);
		expect(readdirSync(folder)).toEqual(['Movie [1080p].en.srt']);
		const rows = await testDb.db.select().from(subtitles);
		expect(rows.map((row) => row.language)).toEqual(['en']);
	});

	it('are removed for episodes too', async () => {
		const { seriesId, episodeId, files } = await seedEpisode();

		await service.deleteEpisodeFile(files[0].id, seriesId, false);

		expect(readdirSync(folder)).toEqual(['Show S01E01 [2160p].mkv']);
		expect(await testDb.db.select().from(subtitles)).toHaveLength(0);
		const status = await LanguageProfileService.getInstance().getEpisodeSubtitleStatus(episodeId);
		expect(status.satisfied).toBe(false);
	});

	describe('when a streaming import replaces it', () => {
		type Retire = Record<
			'retireMovieFiles' | 'retireEpisodeFiles',
			(...args: unknown[]) => Promise<void>
		>;
		const handler = () => new StreamingHandler() as unknown as Retire;

		it('are removed for a movie', async () => {
			const { movieId } = await seedMovie('Movie [1080p].mkv', 'Movie [2160p].strm');
			writeFiles('Movie [1080p].en.srt');
			const files = await testDb.db.select().from(movieFiles);
			const newFile = files.find((file) => file.relativePath.endsWith('.strm'));

			await handler().retireMovieFiles(movieId, rootDir, 'Movie (2024)', {
				multiQuality: false,
				keepFileIds: [newFile?.id]
			});

			expect(readdirSync(folder)).toEqual(['Movie [2160p].strm']);
		});

		it('are removed for an episode', async () => {
			const { seriesId, episodeId, files } = await seedEpisode();

			await handler().retireEpisodeFiles(seriesId, [episodeId], rootDir, 'Show', {
				keepFileIds: [files[1].id]
			});

			expect(readdirSync(folder)).toEqual(['Show S01E01 [2160p].mkv']);
			expect(await testDb.db.select().from(subtitles)).toHaveLength(0);
		});
	});
});
