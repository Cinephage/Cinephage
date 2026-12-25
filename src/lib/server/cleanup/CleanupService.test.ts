import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	cleanupItems,
	downloadClients,
	downloadQueue,
	episodeFiles,
	episodes,
	mediaBrowserServers,
	mediaServerSyncedItems,
	mediaServerSyncedRuns,
	movieFiles,
	movies,
	rootFolders,
	series,
	settings
} from '#lib/server/db/schema.js';
import type { WatchRecord } from '#lib/server/mediaServerStats/types.js';
import type { CleanupRuleInput } from '#lib/shared/cleanup.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

let records: WatchRecord[];
let serverAnswers: boolean;
vi.mock('#lib/server/mediaServerStats/providers/index.js', () => ({
	createStatsProvider: () => ({
		fetchWatchRecords: async () => {
			if (!serverAnswers) throw new Error('no answer');
			return records;
		}
	})
}));

let torrents: { hash: string; savePath: string; contentPath?: string }[];
let clientAnswers: boolean;
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', async (original) => ({
	...(await original<typeof import('#lib/server/downloadClients/DownloadClientManager.js')>()),
	getDownloadClientManager: () => ({
		getClients: async () => [
			{ id: 'qb', name: 'qBittorrent', enabled: true, implementation: 'qbittorrent' },
			{ id: 'sab', name: 'SABnzbd', enabled: true, implementation: 'sabnzbd' }
		],
		getClientInstance: async (id: string) =>
			id === 'qb' && clientAnswers ? { getDownloads: async () => torrents } : undefined
	})
}));

const publishCleanupEvent = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/notifications/core/app-events.js', async (original) => ({
	...(await original<typeof import('#lib/server/notifications/core/app-events.js')>()),
	publishCleanupEvent
}));

const { CleanupService } = await import('./CleanupService.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

const WATCHED_MOVIES: CleanupRuleInput = {
	name: 'Watched movies',
	scope: 'movie',
	condition: 'watched',
	days: 30,
	action: 'files',
	libraryId: null,
	graceDays: 7
};

describe('CleanupService', () => {
	let root: string;
	let service: InstanceType<typeof CleanupService>;

	afterAll(() => destroyTestDb(testDb));

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(settings).run();
		publishCleanupEvent.mockReset();
		root = await mkdtemp(join(tmpdir(), 'cinephage-cleanup-'));
		records = [];
		torrents = [];
		serverAnswers = true;
		clientAnswers = true;
		service = new CleanupService();
		for (const mediaType of ['movie', 'tv']) {
			testDb.db
				.insert(rootFolders)
				.values({ id: mediaType, name: mediaType, path: join(root, mediaType), mediaType })
				.run();
		}
		testDb.db
			.insert(downloadClients)
			.values({
				id: 'qb',
				name: 'qBittorrent',
				implementation: 'qbittorrent',
				host: 'qb',
				port: 80
			})
			.run();
		testDb.db
			.insert(mediaBrowserServers)
			.values({
				id: 'srv',
				name: 'Jellyfin',
				serverType: 'jellyfin',
				host: 'http://jf',
				apiKey: 'k'
			})
			.run();
		testDb.db
			.insert(mediaServerSyncedRuns)
			.values({
				serverId: 'srv',
				status: 'completed',
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString()
			})
			.run();
	});

	afterEach(async () => {
		vi.useRealTimers();
		await rm(root, { recursive: true, force: true });
	});

	async function put(path: string, content = 'video'): Promise<string> {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content);
		return path;
	}

	/** What the media server knows of a title, and who played it when. */
	function onServer(
		item: Partial<typeof mediaServerSyncedItems.$inferInsert> & { serverItemId: string },
		play?: Partial<WatchRecord>
	) {
		testDb.db
			.insert(mediaServerSyncedItems)
			.values({
				serverId: 'srv',
				title: item.serverItemId,
				itemType: 'movie',
				lastSyncedAt: new Date().toISOString(),
				...item
			})
			.run();
		if (play) {
			records.push({
				serverItemId: item.serverItemId,
				watched: false,
				favorite: false,
				lastPlayedDate: null,
				...play
			});
		}
	}

	async function addMovie(tmdbId: number, play?: Partial<WatchRecord>, addedDaysAgo = 100) {
		const id = `m${tmdbId}`;
		const folder = `Movie ${tmdbId}`;
		testDb.db
			.insert(movies)
			.values({
				id,
				tmdbId,
				title: folder,
				path: folder,
				rootFolderId: 'movie',
				hasFile: true,
				monitored: true
			})
			.run();
		testDb.db
			.insert(movieFiles)
			.values({
				id: `f${tmdbId}`,
				movieId: id,
				relativePath: 'movie.mkv',
				size: 1000,
				dateAdded: daysAgo(addedDaysAgo)
			})
			.run();
		onServer({ serverItemId: `i${tmdbId}`, tmdbId }, play);
		await put(join(root, 'movie', folder, 'movie.nfo'), 'nfo');
		return { id, file: await put(join(root, 'movie', folder, 'movie.mkv')) };
	}

	const watched = (days: number): Partial<WatchRecord> => ({
		watched: true,
		lastPlayedDate: daysAgo(days)
	});

	function addSeries(status: string) {
		testDb.db
			.insert(series)
			.values({ id: 's1', tmdbId: 500, title: 'Show', path: 'Show', rootFolderId: 'tv', status })
			.run();
		onServer({ serverItemId: 'show', itemType: 'series', tmdbId: 500 });
	}

	async function addEpisodeFile(numbers: number[], played: number[], days = 60) {
		const name = `S01E${numbers.join('-')}`;
		for (const number of numbers) {
			testDb.db
				.insert(episodes)
				.values({
					id: `e${number}`,
					seriesId: 's1',
					seasonNumber: 1,
					episodeNumber: number,
					hasFile: true,
					monitored: true
				})
				.run();
			onServer(
				{
					serverItemId: `ep${number}`,
					itemType: 'episode',
					tmdbId: 500,
					seasonNumber: 1,
					episodeNumber: number
				},
				played.includes(number) ? watched(days) : undefined
			);
		}
		testDb.db
			.insert(episodeFiles)
			.values({
				id: `ef${numbers[0]}`,
				seriesId: 's1',
				seasonNumber: 1,
				episodeIds: numbers.map((number) => `e${number}`),
				relativePath: join('Season 1', `${name}.mkv`),
				size: 500,
				dateAdded: daysAgo(100)
			})
			.run();
		await put(join(root, 'tv', 'Show', 'Season 1', `${name}.en.srt`), 'subtitles');
		return put(join(root, 'tv', 'Show', 'Season 1', `${name}.mkv`));
	}

	const turnOn = (rule: CleanupRuleInput) => service.setEnabled(service.createRule(rule).id, true);
	const titles = () => service.overview().scheduled.map(({ title }) => title);
	/** The days pass; what the media server says does not change. */
	const later = (days: number) =>
		vi.useFakeTimers({ now: Date.now() + days * DAY_MS, toFake: ['Date'] });
	const resync = () =>
		testDb.db.update(mediaServerSyncedRuns).set({ completedAt: new Date().toISOString() }).run();

	it('has no rule by default and deletes nothing', async () => {
		const { file } = await addMovie(1, watched(90));

		expect(service.overview().rules).toEqual([]);
		expect(await service.run()).toEqual({ scheduled: 0, deleted: 0, errors: 0 });
		expect(existsSync(file)).toBe(true);
	});

	it('leaves a new rule off, and does nothing with it', async () => {
		await addMovie(1, watched(90));

		const rule = service.createRule(WATCHED_MOVIES);

		expect(rule.enabled).toBe(false);
		await service.run();
		expect(titles()).toEqual([]);
	});

	it('announces a movie first, and deletes it after the days of notice', async () => {
		const { id, file } = await addMovie(1, watched(90));
		turnOn(WATCHED_MOVIES);

		expect(await service.run()).toEqual({ scheduled: 1, deleted: 0, errors: 0 });
		expect(existsSync(file)).toBe(true);
		expect(publishCleanupEvent).toHaveBeenCalledWith('cleanup_scheduled', [
			expect.objectContaining({ title: 'Movie 1', size: 1000 })
		]);

		later(6);
		resync();
		expect((await service.run()).deleted).toBe(0);
		expect(existsSync(file)).toBe(true);

		later(2);
		resync();
		expect(await service.run()).toEqual({ scheduled: 0, deleted: 1, errors: 0 });
		expect(existsSync(dirname(file))).toBe(false);
		expect(testDb.db.select().from(movies).where(eq(movies.id, id)).get()).toMatchObject({
			hasFile: false,
			monitored: false
		});
		expect(service.overview()).toMatchObject({
			scheduled: [],
			deleted: [{ title: 'Movie 1', size: 1000 }]
		});
	});

	it('removes the title too when the rule says so', async () => {
		const { id } = await addMovie(1, watched(90));
		turnOn({ ...WATCHED_MOVIES, action: 'title' });
		await service.run();
		later(8);
		resync();
		await service.run();

		expect(testDb.db.select().from(movies).where(eq(movies.id, id)).get()).toBeUndefined();
	});

	it('spares what was watched lately, added lately, not finished, or at an unknown date', async () => {
		await addMovie(1, watched(10));
		await addMovie(2, watched(90), 5);
		await addMovie(3, { watched: false, lastPlayedDate: daysAgo(90) });
		await addMovie(4, { watched: true, lastPlayedDate: null });

		expect(await service.preview(WATCHED_MOVIES)).toEqual([]);
	});

	it('counts the last time anybody played it', async () => {
		await addMovie(1, watched(90));
		records.push({
			serverItemId: 'i1',
			watched: false,
			favorite: false,
			lastPlayedDate: daysAgo(2)
		});

		expect(await service.preview(WATCHED_MOVIES)).toEqual([]);
	});

	it('only calls unwatched what a media server has and nobody started', async () => {
		await addMovie(1);
		await addMovie(2, { lastPlayedDate: daysAgo(80) });
		await addMovie(3);
		testDb.db
			.delete(mediaServerSyncedItems)
			.where(eq(mediaServerSyncedItems.serverItemId, 'i3'))
			.run();

		const matches = await service.preview({ ...WATCHED_MOVIES, condition: 'unwatched' });

		expect(matches.map(({ title }) => title)).toEqual(['Movie 1']);
	});

	it('leaves alone favorites, kept titles and what a torrent client still has', async () => {
		await addMovie(1, { ...watched(90), favorite: true });
		await addMovie(2, watched(90));
		service.setKept('movie', 'm2', true);
		await addMovie(3, watched(90));
		testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: 'qb',
				downloadId: 'abc',
				infoHash: 'ABC',
				title: 'Movie.3',
				movieId: 'm3',
				status: 'seeding-imported'
			})
			.run();
		const inPlace = await addMovie(4, watched(90));
		torrents = [
			{ hash: 'abc', savePath: join(root, 'downloads') },
			{ hash: 'def', savePath: root, contentPath: dirname(inPlace.file) }
		];
		const hardlinked = await addMovie(5, watched(90));
		await link(hardlinked.file, join(root, 'seed.mkv'));
		const gone = await addMovie(6, watched(90));
		await rm(gone.file);
		turnOn(WATCHED_MOVIES);

		const matches = await service.preview(WATCHED_MOVIES);

		expect(Object.fromEntries(matches.map(({ title, blocker }) => [title, blocker]))).toEqual({
			'Movie 1': 'favorite',
			'Movie 2': 'kept',
			'Movie 3': 'seeding',
			'Movie 4': 'seeding',
			'Movie 5': 'shared',
			'Movie 6': 'missing'
		});
		expect(await service.run()).toEqual({ scheduled: 0, deleted: 0, errors: 0 });
	});

	it('does nothing at all when a media server or a torrent client does not answer', async () => {
		await addMovie(1, watched(90));
		turnOn(WATCHED_MOVIES);

		serverAnswers = false;
		await expect(service.run()).rejects.toThrow('no answer');
		serverAnswers = true;
		clientAnswers = false;
		await expect(service.run()).rejects.toThrow('qBittorrent');
		expect(titles()).toEqual([]);
	});

	it('lets go of an announced movie that somebody plays or keeps', async () => {
		const played = await addMovie(1, watched(90));
		const kept = await addMovie(2, watched(90));
		turnOn(WATCHED_MOVIES);
		await service.run();
		expect(titles()).toEqual(['Movie 1', 'Movie 2']);

		service.setKept('movie', 'm2', true);
		expect(titles()).toEqual(['Movie 1']);
		later(8);
		resync();
		records.push({
			serverItemId: 'i1',
			watched: false,
			favorite: false,
			lastPlayedDate: new Date().toISOString()
		});
		expect(await service.run()).toEqual({ scheduled: 0, deleted: 0, errors: 0 });
		expect(existsSync(played.file)).toBe(true);
		expect(existsSync(kept.file)).toBe(true);
		expect(titles()).toEqual([]);
	});

	it('turns a rule off and forgets what it announced when it matches other titles', async () => {
		await addMovie(1, watched(90));
		const { id } = turnOn(WATCHED_MOVIES);
		await service.run();

		expect(service.updateRule(id, { ...WATCHED_MOVIES, name: 'Renamed' }).enabled).toBe(true);
		expect(titles()).toHaveLength(1);
		expect(service.updateRule(id, { ...WATCHED_MOVIES, days: 1 }).enabled).toBe(false);
		expect(titles()).toEqual([]);
	});

	it('keeps an announced title for the next run when it cannot be deleted', async () => {
		await addMovie(1, watched(90));
		turnOn(WATCHED_MOVIES);
		await service.run();
		later(8);
		resync();
		vi.spyOn(
			service as unknown as { deleteTarget: () => Promise<void> },
			'deleteTarget'
		).mockRejectedValue(new Error('busy'));

		expect(await service.run()).toEqual({ scheduled: 0, deleted: 0, errors: 1 });
		expect(testDb.db.select().from(cleanupItems).all()).toMatchObject([{ deletedAt: null }]);
	});

	describe('episodes and series', () => {
		const WATCHED_EPISODES: CleanupRuleInput = { ...WATCHED_MOVIES, scope: 'episode' };
		const WATCHED_SERIES: CleanupRuleInput = {
			...WATCHED_MOVIES,
			scope: 'series',
			action: 'title'
		};

		it('deletes watched episode files with their subtitles, not a file watched in part', async () => {
			addSeries('Returning Series');
			const seen = await addEpisodeFile([1], [1]);
			const half = await addEpisodeFile([2, 3], [2]);
			const unseen = await addEpisodeFile([4], []);
			turnOn(WATCHED_EPISODES);
			await service.run();
			expect(titles()).toEqual(['Show S01E01']);
			later(8);
			resync();
			expect((await service.run()).deleted).toBe(1);

			expect(existsSync(seen)).toBe(false);
			expect(existsSync(seen.replace('.mkv', '.en.srt'))).toBe(false);
			expect(existsSync(half)).toBe(true);
			expect(existsSync(unseen)).toBe(true);
			const state = (id: string) =>
				testDb.db.select().from(episodes).where(eq(episodes.id, id)).get();
			expect(state('e1')).toMatchObject({ hasFile: false, monitored: false });
			expect(state('e4')).toMatchObject({ hasFile: true, monitored: true });
		});

		it('only waits for the downloads that hold the episode', async () => {
			addSeries('Returning Series');
			await addEpisodeFile([1], [1]);
			await addEpisodeFile([2], [2]);
			testDb.db
				.insert(downloadQueue)
				.values({
					downloadClientId: 'qb',
					downloadId: 'x',
					title: 'Show.S01E02',
					seriesId: 's1',
					episodeIds: ['e2'],
					status: 'downloading'
				})
				.run();

			const matches = await service.preview(WATCHED_EPISODES);

			expect(matches.map(({ blocker }) => blocker)).toEqual([null, 'downloading']);
		});

		it('removes a finished show that was watched to the end, and spares one that is not over', async () => {
			addSeries('Returning Series');
			await addEpisodeFile([1], [1]);
			expect(await service.preview(WATCHED_SERIES)).toMatchObject([{ blocker: 'continuing' }]);

			testDb.db.update(series).set({ status: 'Ended' }).run();
			turnOn(WATCHED_SERIES);
			await service.run();
			later(8);
			resync();
			await service.run();

			expect(testDb.db.select().from(series).all()).toEqual([]);
			expect(existsSync(join(root, 'tv', 'Show'))).toBe(false);
		});

		it('spares a show with an episode nobody watched', async () => {
			addSeries('Ended');
			await addEpisodeFile([1], [1]);
			await addEpisodeFile([2], []);

			expect(await service.preview(WATCHED_SERIES)).toEqual([]);
		});
	});
});
