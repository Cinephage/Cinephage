import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	albums,
	artists,
	mediaItems,
	monitoringHistory,
	rootFolders,
	scoringProfiles,
	trackFiles
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const autoSearchMock = vi.fn();
vi.mock('./MusicAutoSearch.js', () => ({
	autoSearchAlbum: (...args: unknown[]) => autoSearchMock(...args)
}));

const { albumsToUpgrade, searchMusicUpgrades } = await import('./MusicUpgradeSearch');

afterAll(() => destroyTestDb(testDb));

const TIERS = [
	{ kind: 'lossless' as const, label: 'Lossless' },
	{ kind: 'lossy' as const, label: 'MP3', formats: ['mp3'] }
];

function seedAlbum(id: string, options: { profile: string; file: string; root?: string }) {
	testDb.db
		.insert(mediaItems)
		.values({ id: `mi-${id}`, kind: 'album', title: id })
		.run();
	testDb.db
		.insert(albums)
		.values({
			id,
			mediaItemId: `mi-${id}`,
			artistId: 'artist',
			title: id,
			monitored: true,
			hasFile: true,
			qualityProfileId: options.profile,
			rootFolderId: options.root
		})
		.run();
	testDb.db
		.insert(trackFiles)
		.values({ albumId: id, relativePath: options.file, sizeBytes: 1, bitrateKbps: 320 })
		.run();
}

beforeEach(() => {
	clearTestDb(testDb);
	autoSearchMock.mockReset();
	testDb.db.insert(artists).values({ id: 'artist', name: 'Artist', monitored: true }).run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'ro', name: 'ro', path: '/ro', mediaType: 'music', readOnly: true })
		.run();
	testDb.db
		.insert(scoringProfiles)
		.values([
			{ id: 'off', name: 'Off', mediaKind: 'music', musicTiers: TIERS },
			{ id: 'on', name: 'On', mediaKind: 'music', musicTiers: TIERS, musicUpgradeUntil: 0 }
		])
		.run();
});

describe('searchMusicUpgrades', () => {
	it('only looks at albums below the rung their profile upgrades to', () => {
		seedAlbum('profile-without-upgrades', { profile: 'off', file: '01.mp3' });
		seedAlbum('already-lossless', { profile: 'on', file: '01.flac' });
		seedAlbum('read-only', { profile: 'on', file: '01.mp3', root: 'ro' });
		seedAlbum('mp3', { profile: 'on', file: '01.mp3' });

		expect(albumsToUpgrade().map(({ id, tier }) => [id, tier])).toEqual([['mp3', 1]]);
	});

	it('asks for something better, records the attempt and then waits for the cooldown', async () => {
		seedAlbum('mp3', { profile: 'on', file: '01.mp3' });
		autoSearchMock.mockResolvedValue({ grabbed: true, release: 'mp3 FLAC', releasesFound: 4 });

		expect(await searchMusicUpgrades(undefined, { cooldownHours: 24 })).toMatchObject({
			searched: 1,
			grabbed: 1
		});
		expect(autoSearchMock.mock.calls[0][1]).toEqual({ betterThanTier: 1 });
		expect(testDb.db.select().from(monitoringHistory).all()).toMatchObject([
			{ taskType: 'upgrade', mediaItemId: 'mi-mp3', status: 'grabbed', isUpgrade: true }
		]);

		expect(await searchMusicUpgrades(undefined, { cooldownHours: 24 })).toMatchObject({
			searched: 0,
			skipped: 1
		});
	});
});
