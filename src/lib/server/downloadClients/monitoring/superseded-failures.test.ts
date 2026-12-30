import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodes,
	movies,
	seasons,
	series
} from '#lib/server/db/schema.js';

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

const removeDownload = vi.fn().mockResolvedValue(undefined);
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: vi.fn().mockResolvedValue({ removeDownload })
	})
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');

const CLIENT = 'client-1';
const db = testDb.db;

async function addRow(values: Partial<typeof downloadQueue.$inferInsert> = {}): Promise<string> {
	const id = randomUUID();
	await db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT,
		downloadId: `job-${id}`,
		title: `Release.${id}`,
		protocol: 'usenet',
		status: 'failed',
		...values
	});
	return id;
}

const statusOf = async (id: string) =>
	(await db.select().from(downloadQueue).where(eq(downloadQueue.id, id)).get())?.status;

/** Import a release, the way the import service reports it. */
async function importRelease(values: Partial<typeof downloadQueue.$inferInsert>) {
	const id = await addRow({ status: 'importing', ...values });
	await getDownloadMonitor().markImported(id, '/library/file.mkv', 'usenet');
	return id;
}

async function addMovie(values: Partial<typeof movies.$inferInsert> = {}): Promise<string> {
	const id = randomUUID();
	await db
		.insert(movies)
		.values({ id, tmdbId: 1, title: 'Dune', path: 'Dune (2021)', hasFile: true, ...values });
	return id;
}

async function addEpisodes(hasFile: boolean[]): Promise<{ seriesId: string; ids: string[] }> {
	const seriesId = randomUUID();
	const seasonId = randomUUID();
	await db.insert(series).values({ id: seriesId, tmdbId: 2, title: 'Farzi', path: 'Farzi' });
	await db.insert(seasons).values({ id: seasonId, seriesId, seasonNumber: 1 });
	const ids = hasFile.map(() => randomUUID());
	await db.insert(episodes).values(
		ids.map((id, index) => ({
			id,
			seriesId,
			seasonId,
			seasonNumber: 1,
			episodeNumber: index + 1,
			hasFile: hasFile[index]
		}))
	);
	return { seriesId, ids };
}

beforeEach(async () => {
	clearTestDb(testDb);
	removeDownload.mockClear();
	await db.insert(downloadClients).values({
		id: CLIENT,
		name: 'sab',
		implementation: 'sabnzbd',
		host: 'localhost',
		port: 8080,
		removeAfterImport: true
	});
});
afterAll(() => destroyTestDb(testDb));

describe('failed downloads after another release was imported', () => {
	it('closes those of the movie and tells the listeners', async () => {
		const movieId = await addMovie();
		const other = await addMovie({ tmdbId: 9, title: 'Other' });
		const failed = [await addRow({ movieId }), await addRow({ movieId })];
		const unrelated = await addRow({ movieId: other });
		const removed: string[] = [];
		const listener = (id: string) => removed.push(id);
		getDownloadMonitor().on('queue:removed', listener);

		const imported = await importRelease({ movieId });
		getDownloadMonitor().off('queue:removed', listener);

		for (const id of failed) expect(await statusOf(id)).toBe('removed');
		expect(removed.sort()).toEqual([...failed].sort());
		expect(await statusOf(unrelated)).toBe('failed');
		expect(await statusOf(imported)).toBe('imported');
	});

	it('turns the record of the failure into a removed one that says why', async () => {
		const movieId = await addMovie();
		const addedAt = '2026-12-30T10:00:00.000Z';
		const id = await addRow({ movieId, title: 'Dune.2021.1080p-BAD', addedAt });
		await db.insert(downloadHistory).values({
			downloadClientId: CLIENT,
			downloadId: `job-${id}`,
			title: 'Dune.2021.1080p-BAD',
			movieId,
			status: 'failed',
			statusReason: 'Missing articles',
			grabbedAt: addedAt
		});

		await importRelease({ movieId });

		const records = await db
			.select()
			.from(downloadHistory)
			.where(eq(downloadHistory.downloadId, `job-${id}`));
		expect(records).toMatchObject([
			{
				title: 'Dune.2021.1080p-BAD',
				status: 'removed',
				statusReason: 'Another release was imported'
			}
		]);
	});

	it('keeps a pack until each of its episodes has a file', async () => {
		const { seriesId, ids } = await addEpisodes([true, false]);
		const pack = await addRow({ seriesId, episodeIds: ids });
		const first = await addRow({ seriesId, episodeIds: [ids[0]] });
		const unknown = await addRow({ seriesId, episodeIds: null });

		await importRelease({ seriesId, episodeIds: [ids[0]] });
		expect(await statusOf(first)).toBe('removed');
		expect(await statusOf(pack)).toBe('failed');

		await db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, ids[1]));
		await importRelease({ seriesId, episodeIds: [ids[1]] });
		expect(await statusOf(pack)).toBe('removed');
		expect(await statusOf(unknown)).toBe('failed');
	});

	it('keeps the failure of another quality of a movie that wants several', async () => {
		const movieId = await addMovie({ desiredQualities: ['1080p', '2160p'] });
		const uhd = await addRow({ movieId, quality: { resolution: '2160p' } });
		const hd = await addRow({ movieId, quality: { resolution: '1080p' } });

		await importRelease({ movieId, quality: { resolution: '1080p' } });

		expect(await statusOf(hd)).toBe('removed');
		expect(await statusOf(uhd)).toBe('failed');
	});

	it('leaves a failed torrent alone, which would count as an orphan without its row', async () => {
		const movieId = await addMovie();
		const torrent = await addRow({ movieId, protocol: 'torrent' });

		await importRelease({ movieId });

		expect(await statusOf(torrent)).toBe('failed');
	});

	it('cleans the client only where that is wanted and no file is at stake', async () => {
		const movieId = await addMovie();
		await db.insert(downloadClients).values({
			id: 'keeps',
			name: 'sab 2',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8081,
			removeAfterImport: false
		});
		const gone = await addRow({ movieId });
		await addRow({ movieId, downloadClientId: 'keeps' });
		await addRow({ movieId, importFailed: true });

		await importRelease({ movieId });

		await vi.waitFor(() => expect(removeDownload).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(removeDownload.mock.calls).toEqual([[`job-${gone}`, false]]);
	});
});
