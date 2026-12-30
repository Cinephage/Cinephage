import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { arrIdMappings, arrNotificationConfigs } from '#lib/server/db/schema.js';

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

const { createNotification, notifyMovieDownload, notifySeriesDownload } =
	await import('./notifications.js');
const { getOrAssignArrId } = await import('./ArrIdMappingService.js');

const fetchMock = vi.fn();

function hook(name: string, flags: { onDownload?: boolean; onUpgrade?: boolean }) {
	return {
		name,
		implementation: 'Webhook',
		...flags,
		fields: [{ name: 'url', value: `http://hooks.test/${name}` }]
	};
}

function calledUrls(): string[] {
	return fetchMock.mock.calls.map(([url]) => String(url)).sort();
}

function payloads(): Array<Record<string, unknown>> {
	return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
}

beforeEach(() => {
	testDb.db.delete(arrNotificationConfigs).run();
	fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const MOVIE = {
	id: 'movie',
	title: 'Anchorman 2',
	tmdbId: 109443,
	folderPath: '/movies/Anchorman 2 (2013)'
};
const MOVIE_FILE = {
	fileId: 'movie-file',
	sourcePath: '/downloads/movies/Anchorman.2/anchorman2.mkv',
	relativePath: 'Anchorman 2.mkv',
	path: '/movies/Anchorman 2 (2013)/Anchorman 2.mkv',
	quality: '1080p',
	size: 1
};

describe('arr-compat import notifications', () => {
	beforeEach(async () => {
		for (const app of ['radarr', 'sonarr'] as const) {
			await createNotification(app, hook(`${app}-import`, { onDownload: true }));
			await createNotification(app, hook(`${app}-upgrade`, { onUpgrade: true }));
			await createNotification(app, hook(`${app}-both`, { onDownload: true, onUpgrade: true }));
		}
	});

	it('sends a first movie import only to On Import connections', async () => {
		await notifyMovieDownload(MOVIE, MOVIE_FILE);
		expect(calledUrls()).toEqual([
			'http://hooks.test/radarr-both',
			'http://hooks.test/radarr-import'
		]);
		expect(payloads().every((p) => p.eventType === 'Download' && p.isUpgrade === false)).toBe(true);
		expect(payloads()[0]).toMatchObject({
			movie: { folderPath: MOVIE.folderPath },
			movieFile: { id: expect.any(Number), path: MOVIE_FILE.path }
		});
		expect(payloads()[0].movieFile).not.toHaveProperty('fileId');
	});

	it('sends a movie upgrade only to On Upgrade connections, flagged isUpgrade', async () => {
		await notifyMovieDownload(MOVIE, MOVIE_FILE, true);
		expect(calledUrls()).toEqual([
			'http://hooks.test/radarr-both',
			'http://hooks.test/radarr-upgrade'
		]);
		expect(payloads().every((p) => p.isUpgrade === true)).toBe(true);
	});

	it('sends the air date of an episode as a full timestamp', async () => {
		const episode = {
			id: 'episode',
			episodeNumber: 1,
			seasonNumber: 1,
			title: 'Pilot',
			overview: null
		};
		const file = { ...MOVIE_FILE, fileId: 'episode-file' };
		await notifySeriesDownload(
			{ id: 'series', title: 'Show', tvdbId: 1, path: '/tv/Show' },
			[{ ...episode, airDate: '2020-01-01' }],
			file
		);
		expect(payloads()[0].episodes).toMatchObject([{ airDateUtc: '2020-01-01T00:00:00.000Z' }]);
	});

	it('names the download, its source file and the media of an import', async () => {
		await notifyMovieDownload(MOVIE, MOVIE_FILE, false, 'job-1');
		expect(payloads()[0]).toMatchObject({
			downloadId: 'job-1',
			movie: { id: await getOrAssignArrId('movie', MOVIE.id) },
			movieFile: { sourcePath: MOVIE_FILE.sourcePath }
		});

		fetchMock.mockClear();
		const episode = { seasonNumber: 1, title: null, overview: null, airDate: null };
		await notifySeriesDownload(
			{ id: 'series', title: 'Show', tvdbId: 1, path: '/tv/Show' },
			[
				{ ...episode, id: 'episode-1', episodeNumber: 1 },
				{ ...episode, id: 'episode-2', episodeNumber: 2 }
			],
			{ ...MOVIE_FILE, fileId: 'episode-file' },
			true,
			'job-2'
		);
		expect(payloads()[0]).toMatchObject({
			downloadId: 'job-2',
			series: { id: await getOrAssignArrId('series', 'series') },
			episodes: [
				{ id: await getOrAssignArrId('episode', 'episode-1') },
				{ id: await getOrAssignArrId('episode', 'episode-2') }
			],
			episodeFile: { sourcePath: MOVIE_FILE.sourcePath }
		});
	});

	it('leaves the download id out when there is none', async () => {
		await notifyMovieDownload(MOVIE, MOVIE_FILE, false, null);
		expect(payloads()[0]).not.toHaveProperty('downloadId');
	});

	it('assigns no file id when nobody listens', async () => {
		testDb.db.delete(arrNotificationConfigs).run();
		testDb.db.delete(arrIdMappings).run();
		await notifyMovieDownload(MOVIE, MOVIE_FILE);
		expect(testDb.db.select().from(arrIdMappings).all()).toEqual([]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('splits episode imports and upgrades the same way', async () => {
		const series = { id: 'series', title: 'Show', tvdbId: 1, path: '/tv/Show' };
		const episodes = [
			{
				id: 'episode',
				episodeNumber: 1,
				seasonNumber: 1,
				title: 'Pilot',
				overview: null,
				airDate: null
			}
		];
		const file = {
			fileId: 'episode-file',
			relativePath: 'S01E01.mkv',
			path: '/tv/Show/S01E01.mkv',
			quality: '1080p',
			size: 1
		};

		await notifySeriesDownload(series, episodes, file);
		expect(calledUrls()).toEqual([
			'http://hooks.test/sonarr-both',
			'http://hooks.test/sonarr-import'
		]);
		expect(payloads()[0]).toMatchObject({
			series: { path: series.path },
			episodeFile: { path: file.path }
		});

		fetchMock.mockClear();
		await notifySeriesDownload(series, episodes, file, true);
		expect(calledUrls()).toEqual([
			'http://hooks.test/sonarr-both',
			'http://hooks.test/sonarr-upgrade'
		]);
		expect(payloads().every((p) => p.isUpgrade === true)).toBe(true);
	});
});
