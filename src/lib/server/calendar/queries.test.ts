import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as schema from '#lib/server/db/schema.js';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { getCalendarData, getUpcomingItems } from './queries.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const tmdbMock = vi.hoisted(() => ({
	getNowPlaying: vi.fn(),
	getUpcoming: vi.fn(),
	getOnTheAir: vi.fn()
}));

vi.mock('#lib/server/tmdb.js', () => ({ tmdb: tmdbMock }));

function seedAlbum(releaseDate: string | null, monitored = true) {
	const mediaItemId = randomUUID();
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: mediaItemId, kind: 'music', title: 'Discovery' })
		.run();
	const artistId = randomUUID();
	testDb.db.insert(schema.artists).values({ id: artistId, name: 'Daft Punk' }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: randomUUID(),
			mediaItemId,
			artistId,
			title: 'Discovery',
			year: 2001,
			releaseDate,
			monitored
		})
		.run();
}

beforeEach(() => {
	clearTestDb(testDb);
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('getUpcomingItems', () => {
	it('leaves out what is in the library already', async () => {
		testDb.db
			.insert(schema.series)
			.values({ id: 'show', tmdbId: 1, title: 'Show', path: 'Show', monitored: true })
			.run();
		testDb.db
			.insert(schema.episodes)
			.values(
				[true, false, false].map((hasFile, i) => ({
					seriesId: 'show',
					seasonNumber: 2,
					episodeNumber: i + 1,
					airDate: '2999-01-01',
					hasFile
				}))
			)
			.run();
		testDb.db
			.insert(schema.movies)
			.values([
				{ id: 'here', tmdbId: 10, title: 'Here', path: 'Here', hasFile: true },
				{ id: 'waited-for', tmdbId: 11, title: 'Waited for', path: 'Waited for' }
			])
			.run();
		const film = (id: number, title: string) => ({ id, title, release_date: '2999-02-01' });
		const page = (results: unknown[]) => ({ results, total_pages: 1 });
		tmdbMock.getNowPlaying.mockResolvedValue(page([]));
		tmdbMock.getUpcoming.mockResolvedValue(page([film(10, 'Here'), film(11, 'Waited for')]));
		tmdbMock.getOnTheAir.mockResolvedValue(page([]));

		const items = await getUpcomingItems(7, false);

		expect(items.map((item) => item.subtitle ?? item.title)).toEqual([
			'S02E02',
			'S02E03',
			'Waited for'
		]);
	});
});

describe('getCalendarData music', () => {
	it('places a monitored album on its release day', async () => {
		seedAlbum('2001-02-26');

		const days = await getCalendarData('2001-02', 'music');

		const day = days.find((entry) => entry.date === '2001-02-26');
		expect(day?.albums).toHaveLength(1);
		expect(day?.albums[0]).toMatchObject({
			title: 'Discovery',
			artistName: 'Daft Punk',
			releaseDate: '2001-02-26'
		});
		expect(days.every((entry) => entry.movies.length === 0 && entry.episodes.length === 0)).toBe(
			true
		);
	});

	it('skips unmonitored albums and partial dates', async () => {
		seedAlbum('2001-02-26', false);
		seedAlbum('2001-02');

		const days = await getCalendarData('2001-02', 'music');

		expect(days.every((entry) => entry.albums.length === 0)).toBe(true);
	});

	it('leaves albums out of a video-only view', async () => {
		seedAlbum('2001-02-26');

		const days = await getCalendarData('2001-02', 'episodes');

		expect(days.every((entry) => entry.albums.length === 0)).toBe(true);
	});
});
