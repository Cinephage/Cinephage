import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../test/db-helper.js';
import { api } from '../../../../../test/api-helper.js';

/**
 * Discover's "add N selected albums" action: one request resolves the
 * library/root folder once and adds each item through the same per-album
 * path the single-add route uses, so mixed MusicBrainz and Deezer selections
 * both land and a bad item in the middle does not sink the rest.
 */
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

vi.mock('#lib/server/music/MusicAutoSearch.js', () => ({
	searchAddedAlbums: vi.fn()
}));

vi.mock('#lib/server/music/musicbrainz.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/server/music/musicbrainz.js')>(
		'#lib/server/music/musicbrainz.js'
	);
	return {
		...actual,
		musicBrainz: {
			getReleaseGroup: vi.fn(),
			getReleaseGroupReleases: vi.fn(),
			getRelease: vi.fn(),
			getReleaseGroupWithTracklist: vi.fn(),
			searchReleaseGroups: vi.fn()
		}
	};
});

vi.mock('#lib/server/music/deezerCatalogAlbum.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/server/music/deezerCatalogAlbum.js')>(
		'#lib/server/music/deezerCatalogAlbum.js'
	);
	return {
		...actual,
		catalogAlbum: vi.fn()
	};
});

const { musicBrainz } = await import('#lib/server/music/musicbrainz.js');
const { catalogAlbum, CatalogAlbumError } = await import('#lib/server/music/deezerCatalogAlbum.js');
const mockedMusicBrainz = vi.mocked(musicBrainz, true);
const mockedCatalogAlbum = vi.mocked(catalogAlbum);
const { POST } = await import('./+server.js');

const RELEASE_GROUP_MBID = '48117b90-a16e-34ca-a514-19c702df1158';
const OTHER_RELEASE_GROUP_MBID = '7f6b5f5c-8f0a-4e3a-9d1e-8e6f2c1a2b3c';

const RELEASE_GROUP = {
	mbid: RELEASE_GROUP_MBID,
	title: 'Discovery',
	primaryType: 'Album',
	secondaryTypes: [],
	firstReleaseDate: '2001-02-26',
	year: 2001,
	artist: { mbid: '056e4f3e-d505-4dad-8ec1-d04f521cbb56', name: 'Daft Punk' }
};

const RELEASE = {
	mbid: 'ab5ca495-8983-41b9-86b4-46a981d173be',
	title: 'Discovery',
	status: 'Official',
	country: 'JP',
	barcode: '4988006788367',
	packaging: 'Jewel Case',
	labelName: 'Virgin',
	catalogNumber: 'VJCP-68283',
	date: '2001-03-10',
	year: 2001,
	mediaCount: 1,
	trackCount: 1,
	duration: 321,
	tracks: [
		{
			recordingMbid: 'rec-1',
			title: 'One More Time',
			artistCredit: 'Daft Punk',
			discNumber: 1,
			trackNumber: 1,
			position: 1,
			duration: 321
		}
	]
};

const CATALOG_RESULT = {
	album: {
		sourceId: '987654',
		title: 'HIGH HONEY DRIP',
		releaseDate: '2024-06-14',
		year: 2024,
		primaryType: 'Single',
		barcode: null
	},
	artist: { name: 'Deadfolk Prophet' },
	tracks: [{ title: 'HIGH HONEY DRIP', duration: 187, discNumber: 1, trackNumber: 1 }]
};

beforeEach(() => {
	clearTestDb(testDb);
	vi.clearAllMocks();
	mockedMusicBrainz.getReleaseGroupWithTracklist.mockImplementation(async (mbid: string) => {
		if (mbid === RELEASE_GROUP_MBID) return { group: RELEASE_GROUP, release: RELEASE };
		throw new Error(`unexpected mbid ${mbid}`);
	});
	mockedCatalogAlbum.mockResolvedValue(CATALOG_RESULT);
});

afterAll(() => destroyTestDb(testDb));

describe('POST /api/music/albums/bulk', () => {
	it('adds a mix of MusicBrainz and Deezer items in one request', async () => {
		const { status, data } = await api.post<any>(POST, {
			items: [{ releaseGroupMbid: RELEASE_GROUP_MBID }, { deezerAlbumId: '987654' }]
		});

		expect(status).toBe(200);
		expect(data.added).toBe(2);
		expect(data.skipped).toBe(0);
		expect(data.errors).toEqual([]);
	});

	it('counts an already-added album as skipped rather than added again', async () => {
		await api.post<any>(POST, { items: [{ releaseGroupMbid: RELEASE_GROUP_MBID }] });

		const { data } = await api.post<any>(POST, {
			items: [{ releaseGroupMbid: RELEASE_GROUP_MBID }]
		});

		expect(data.added).toBe(0);
		expect(data.skipped).toBe(1);
	});

	it('keeps going after one item fails, reporting it in errors', async () => {
		mockedMusicBrainz.getReleaseGroupWithTracklist.mockImplementation(async (mbid: string) => {
			if (mbid === OTHER_RELEASE_GROUP_MBID) throw new Error('release group has no editions');
			return { group: RELEASE_GROUP, release: RELEASE };
		});

		const { status, data } = await api.post<any>(POST, {
			items: [
				{ releaseGroupMbid: OTHER_RELEASE_GROUP_MBID },
				{ releaseGroupMbid: RELEASE_GROUP_MBID }
			]
		});

		expect(status).toBe(200);
		expect(data.added).toBe(1);
		expect(data.errors).toHaveLength(1);
		expect(data.errors[0].error).toMatch(/no editions/i);
	});

	it('rejects a request with neither id on an item', async () => {
		const { status, data } = await api.post<any>(POST, { items: [{}] });
		expect(status).toBe(400);
		expect(data.error).toBe('Invalid request');
	});

	it('rejects more than 100 items', async () => {
		const items = Array.from({ length: 101 }, () => ({ releaseGroupMbid: RELEASE_GROUP_MBID }));
		const { status } = await api.post<any>(POST, { items });
		expect(status).toBe(400);
	});

	it('rejects an unknown quality profile before adding anything', async () => {
		const { status, data } = await api.post<any>(POST, {
			items: [{ releaseGroupMbid: RELEASE_GROUP_MBID }],
			qualityProfileId: 'not-a-real-profile'
		});
		expect(status).toBe(400);
		expect(data.error).toMatch(/Unknown music quality profile/);
		expect(mockedMusicBrainz.getReleaseGroupWithTracklist).not.toHaveBeenCalled();
	});

	it('maps a Deezer catalog failure to its own error for that item only', async () => {
		mockedCatalogAlbum.mockRejectedValue(new CatalogAlbumError('gone', 404));

		const { data } = await api.post<any>(POST, {
			items: [{ deezerAlbumId: '987654' }, { releaseGroupMbid: RELEASE_GROUP_MBID }]
		});

		expect(data.added).toBe(1);
		expect(data.errors).toEqual([{ ref: { deezerAlbumId: '987654' }, error: 'gone' }]);
	});
});
