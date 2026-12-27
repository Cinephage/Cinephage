/**
 * Another act's version of an album has the same title, and its release name
 * often gives the original artist too. The searches run for real on a real
 * database; the indexers and the download client are stand-ins.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper.js';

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

let offered: string[] = [];
let category: number;
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search: async () => ({
			releases: offered.map((title) => ({
				title,
				guid: title,
				protocol: 'usenet',
				categories: [category],
				downloadUrl: 'http://indexer.test/get',
				size: 400_000_000
			})),
			indexerResults: [],
			searchTimeMs: 0
		})
	})
}));
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientForProtocol: async (protocol: string) =>
			protocol === 'usenet'
				? {
						client: { id: 'client-1', name: 'Client', categoryMap: { music: 'music' } },
						instance: { addDownload: async () => 'download-1' }
					}
				: undefined
	})
}));

const { musicSearchService } = await import('./MusicSearchService.js');
const { musicGrabService } = await import('./MusicGrabService.js');
const { autoSearchAlbum, releaseMatchesAlbum } = await import('./MusicAutoSearch.js');
const { searchMissingMusic } = await import('./MusicMonitoringSearch.js');
const { searchMusicUpgrades } = await import('./MusicUpgradeSearch.js');

const RIGHT = 'Paper Lanterns-Glass Harbour-CD-FLAC-2020-GRP';
/** Better quality, and it names the artist, as a cover album often does. */
const COVER = 'Copper Finch-Glass Harbour Paper Lanterns-24BIT-WEB-FLAC-2022-GRP';

interface Seed {
	artist?: Partial<typeof schema.artists.$inferInsert>;
	album?: Partial<typeof schema.albums.$inferInsert>;
	track?: Partial<typeof schema.tracks.$inferInsert>;
}

function seed({ artist = {}, album = {}, track = {} }: Seed = {}) {
	testDb.db
		.insert(schema.artists)
		.values({ id: 'artist-1', name: 'Paper Lanterns', ...artist })
		.run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Glass Harbour',
			qualityProfileId: 'profile-1',
			...album
		})
		.run();
	testDb.db
		.insert(schema.tracks)
		.values({ id: 'track-1', albumId: 'album-1', title: 'First Light', ...track })
		.run();
}

const named = (name: string): Seed => ({ artist: { name } });
const titled = (title: string): Seed => ({ album: { title } });

const search = () => musicSearchService.searchForAlbum('album-1');
const grabbed = () => testDb.db.select().from(schema.downloadQueue).all();
const autoSearch = ({ artist, album }: Seed = {}) =>
	autoSearchAlbum({
		id: 'album-1',
		title: album?.title ?? 'Glass Harbour',
		artistName: artist?.name ?? 'Paper Lanterns'
	});

beforeEach(() => {
	category = 3000;
	clearTestDb(testDb);
	testDb.db.delete(schema.rejectedReleases).run();
	testDb.db
		.insert(schema.scoringProfiles)
		.values({
			id: 'profile-1',
			name: 'Best first',
			mediaKind: 'music',
			musicTiers: [
				{ kind: 'lossless', label: '24-bit', minBitDepth: 24 },
				{ kind: 'lossless', label: 'Lossless' },
				{ kind: 'lossy', label: 'MP3', formats: ['mp3'] }
			],
			musicUpgradeUntil: 0
		})
		.run();
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: 'item-1', kind: 'album', title: 'Glass Harbour' })
		.run();
	testDb.db
		.insert(schema.downloadClients)
		.values({
			id: 'client-1',
			name: 'Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080
		})
		.run();
});

afterAll(() => destroyTestDb(testDb));

describe('a better release of another artist that names the original one', () => {
	beforeEach(() => {
		offered = [COVER, RIGHT];
	});

	it('is listed below the right one, rejected with the reason', async () => {
		seed();
		expect((await search()).candidates).toMatchObject([
			{ title: RIGHT, accepted: true },
			{
				title: COVER,
				accepted: false,
				reasons: [`looks like another artist's version: the name starts with "Copper Finch"`]
			}
		]);
	});

	it('is not taken when a grab names no release', async () => {
		seed();
		expect((await musicGrabService.grabAlbum('album-1')).title).toBe(RIGHT);
	});

	it('is not taken by the search for one album', async () => {
		seed();
		expect(await autoSearch()).toMatchObject({ grabbed: true, release: RIGHT });
	});

	it('is not taken by the search for missing albums', async () => {
		seed();
		await searchMissingMusic();
		expect(grabbed()).toMatchObject([{ title: RIGHT, isUpgrade: false }]);
	});

	it('is not taken as an upgrade', async () => {
		seed({ album: { hasFile: true } });
		testDb.db
			.insert(schema.trackFiles)
			.values({ albumId: 'album-1', relativePath: '01.mp3', sizeBytes: 1, bitrateKbps: 320 })
			.run();

		await searchMusicUpgrades();

		expect(grabbed()).toMatchObject([{ title: RIGHT, isUpgrade: true }]);
	});

	it('is taken when a person picks it from the list', async () => {
		seed();
		const result = await musicGrabService.grabAlbum('album-1', { releaseGuid: COVER });
		expect(result.title).toBe(COVER);
	});

	it('is not reported as a release of the album outside its quality profile', async () => {
		seed();
		offered = [COVER, 'Paper Lanterns-Glass Harbour-2020-GRP'];

		expect(await autoSearch()).toMatchObject({ grabbed: false });

		expect(
			testDb.db
				.select({ title: schema.rejectedReleases.releaseTitle })
				.from(schema.rejectedReleases)
				.all()
		).toEqual([{ title: 'Paper Lanterns-Glass Harbour-2020-GRP' }]);
	});

	it.each([COVER, 'Copper Finch-First Light Paper Lanterns-WEB-FLAC-2022-GRP'])(
		'is rejected in a track search: %s',
		async (title) => {
			seed();
			offered = [title];
			expect((await musicSearchService.searchForTrack('track-1')).candidates).toMatchObject([
				{ title, accepted: false, anotherArtist: 'Copper Finch' }
			]);
		}
	);

	it('is rejected in an artist search', async () => {
		seed();
		expect((await musicSearchService.searchForArtist('artist-1')).candidates).toMatchObject([
			{ title: RIGHT, accepted: true },
			{ title: COVER, accepted: false, anotherArtist: 'Copper Finch' }
		]);
	});
});

describe('names that put another act in the place of the artist', () => {
	it.each<{ title: string; act: string; wanted?: Seed }>([
		{ title: 'Copper_Finch-Glass_Harbour_Paper_Lanterns-WEB-FLAC-2022-GRP', act: 'Copper_Finch' },
		{ title: 'K\u00fcrb-Glass Harbour Paper Lanterns-WEB-FLAC-2022-GRP', act: 'K\u00fcrb' },
		{
			title: "Copper Finch-Don't Look 2 Hill & Vale-WEB-FLAC-2022-GRP",
			act: 'Copper Finch',
			wanted: { ...named('Hill & Vale'), ...titled('Don\u2019t Look 2') }
		},
		// "The" and "and" are no words two acts share.
		{
			title: 'The Blenkes-Glass Harbour The Quorls-WEB-FLAC-2022-GRP',
			act: 'The Blenkes',
			wanted: named('The Quorls')
		},
		{
			title: 'Ox and Elk-Glass Harbour Hill and Vale-WEB-FLAC-2022-GRP',
			act: 'Ox and Elk',
			wanted: named('Hill & Vale')
		}
	])('$title', async ({ title, act, wanted }) => {
		seed(wanted);
		offered = [title];
		expect((await search()).candidates).toMatchObject([{ accepted: false, anotherArtist: act }]);
	});
});

describe('names the automatic search still takes', () => {
	const TITLE_AND_ARTIST = 'Glass Harbour Paper Lanterns';

	it.each<{ why: string; title: string; wanted?: Seed }>([
		{ why: 'artist in brackets', title: 'Series Name-Glass Harbour (Paper Lanterns)-FLAC-GRP' },
		{ why: 'artist first', title: 'Harbour House-Paper Lanterns Glass Harbour-FLAC-2020-GRP' },
		{ why: 'artist again', title: `Series Name-${TITLE_AND_ARTIST}-FLAC-Paper Lanterns-GRP` },
		{ why: 'loose hyphen', title: `Harbour House -${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'loose hyphen', title: `Harbour House- ${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'loose hyphen', title: `Harbour House-${TITLE_AND_ARTIST} - FLAC` },
		// In front stands something that may be no act.
		{ why: 'short word', title: `Pop-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'number', title: `ABC123-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'site', title: `somesite.xyz-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{
			why: 'other script',
			title: `Trio \u0417\u043e\u0440\u0432\u0430\u043d-${TITLE_AND_ARTIST}-FLAC-2020-GRP`
		},
		{
			why: 'artist in another script',
			title: 'Zorvan-Glass Harbour Trio \u0417\u043e\u0440\u0432\u0430\u043d-FLAC-2020-GRP',
			wanted: named('Trio \u0417\u043e\u0440\u0432\u0430\u043d')
		},
		{ why: 'edition', title: `Remastered-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'format', title: `FLAC-${TITLE_AND_ARTIST}-2020-GRP` },
		{ why: 'source', title: `Vinyl-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'nobody', title: `Various-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'nobody', title: `Unknown Artist-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'nobody', title: `Harbour Soundtrack-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		// The front can be the artist.
		{ why: 'part of the name', title: `Lantern Trio-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		{ why: 'run together', title: `PaperLanternsOfficial-${TITLE_AND_ARTIST}-FLAC-2020-GRP` },
		// Sources credit different people for these albums.
		{
			why: 'compilation',
			title: 'Harbour House-Glass Harbour Various Artists-FLAC-2020-GRP',
			wanted: named('Various Artists')
		},
		{ why: 'soundtrack', title: COVER, wanted: { album: { secondaryTypes: ['Soundtrack'] } } },
		{ why: 'classical', title: COVER, wanted: { album: { genres: ['Classical'] } } },
		{ why: 'classical', title: COVER, wanted: { artist: { genres: ['neoclassical'] } } }
	])('$why: $title', async ({ title, wanted }) => {
		seed(wanted);
		offered = [title];
		expect(await autoSearch(wanted)).toMatchObject({ grabbed: true, release: title });
	});

	it('an act that any track of the album is credited to', async () => {
		seed({ track: { artistCredit: 'Paper Lanterns' } });
		testDb.db
			.insert(schema.tracks)
			.values([
				{ albumId: 'album-1', title: 'Second Light', artistCredit: 'Copper Finch' },
				{ albumId: 'album-1', title: 'Third Light', artistCredit: 'Ember Vale' }
			])
			.run();
		offered = [COVER];
		expect(await autoSearch()).toMatchObject({ grabbed: true, release: COVER });
	});

	it('two fields only, which say too little', async () => {
		seed();
		category = 3040; // The indexer's lossless category; the name states no format.
		offered = ['Harbour House-Glass Harbour Paper Lanterns'];
		expect(await autoSearch()).toMatchObject({ grabbed: true, release: offered[0] });
	});

	it('the right artist, however the name is built', async () => {
		seed();
		offered = [
			'Paper_Lanterns-Glass_Harbour-WEB-FLAC-2020-GRP',
			'Paper.Lanterns.-.Glass.Harbour.2020.FLAC',
			'Paper Lanterns - Glass Harbour (2020) [FLAC 24-96]',
			'[GRP] Paper Lanterns - Glass Harbour FLAC',
			'The Paper Lanterns - Glass Harbour FLAC',
			'Lanterns, Paper - Glass Harbour FLAC',
			'Paper Lanterns & Other - Glass Harbour FLAC',
			'Paper Lanterns feat. Other - Glass Harbour FLAC',
			'Other and Paper Lanterns - Glass Harbour FLAC',
			'Paper Lanterns Quartet - Glass Harbour FLAC',
			'2020 - Paper Lanterns - Glass Harbour FLAC',
			'Label Records - Paper Lanterns - Glass Harbour FLAC',
			'site.org - Paper Lanterns - Glass Harbour FLAC',
			'FLAC - Paper Lanterns - Glass Harbour',
			'01 - Paper Lanterns - Glass Harbour FLAC',
			'Pop - Glass Harbour - Paper Lanterns FLAC',
			'Series Name - Glass Harbour - Paper Lanterns FLAC',
			'Unplugged: Glass Harbour (Paper Lanterns) FLAC',
			'Other Name (Paper Lanterns) - Glass Harbour FLAC',
			'Other Name [aka Paper Lanterns] - Glass Harbour FLAC',
			'Paper Lanterns - Covers - Glass Harbour FLAC',
			'Paper Lanterns - The Tribute Sessions - Glass Harbour FLAC',
			'Glass Harbour - Paper Lanterns FLAC',
			'Glass Harbour - Orchestra - Paper Lanterns FLAC',
			'Paper Lanterns - Discography - Glass Harbour FLAC',
			'Paper Lanterns - Glass Harbour + Other (Deluxe Edition) Remastered FLAC',
			'Paper Lanterns aka Other - Glass Harbour FLAC',
			'Paper Lanterns - Karaoke Nights - Glass Harbour FLAC',
			'Harbour House-Glass_Harbour-Paper_Lanterns-FLAC',
			'Harbour House - Glass Harbour Paper Lanterns - FLAC',
			'Paper Lanterns Covers-Paper Lanterns - Glass Harbour-FLAC-GRP',
			'Paper Lanterns Piano Covers-Paper Lanterns - Glass Harbour - Piano Covers-FLAC-GRP'
		];

		const { candidates } = await musicSearchService.searchForAlbum('album-1', {
			limit: offered.length
		});

		expect(candidates.filter(({ accepted }) => accepted)).toHaveLength(offered.length);
		for (const { title } of candidates) {
			expect(releaseMatchesAlbum('Glass Harbour', title, 'Paper Lanterns'), title).toBe(true);
		}
	});
});

describe('names that do not give the artist', () => {
	it('stay in the list as they were, and the automatic search leaves them', async () => {
		seed();
		offered = [
			'Copper Finch-Glass Harbour-24BIT-WEB-FLAC-2022-GRP',
			'Label Records - Glass Harbour FLAC',
			'Remastered - Glass Harbour FLAC',
			'Lossless - Glass Harbour FLAC',
			'Hi-Res - Glass Harbour FLAC',
			'24bit - Glass Harbour FLAC',
			'Pop - Glass Harbour (2020) FLAC',
			'New - Glass Harbour FLAC',
			'Album - Glass Harbour FLAC',
			'ABC123 - Glass Harbour FLAC',
			'[FLAC] Music / Glass Harbour',
			'Original Score - Glass Harbour FLAC',
			'Music From The Motion Picture - Glass Harbour FLAC',
			'PL - Glass Harbour FLAC',
			'Orchestra, Conductor - Glass Harbour FLAC',
			'FLAC - Glass Harbour',
			'VA-Glass_Harbour-OST-CD-FLAC-2020-GRP'
		];

		const { candidates } = await search();

		expect(candidates).toHaveLength(offered.length);
		expect(candidates.filter(({ accepted, reasons }) => !accepted || reasons?.length)).toEqual([]);
		expect(await autoSearch()).toMatchObject({ grabbed: false });
	});
});
