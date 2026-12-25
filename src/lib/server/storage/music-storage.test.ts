import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	albums,
	artists,
	mediaBrowserServers,
	mediaItems,
	mediaServerSyncedItems,
	trackFiles,
	tracks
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

import { db } from '#lib/server/db/index.js';
import { findMusicSyncGaps, findDuplicateTrackAlbums } from './music-storage.js';
import { fileMeetsProfile, type MusicQualityProfile } from '#lib/server/music/parse-release.js';
import { UnplayedRule } from './insights/rules/UnplayedRule.js';
import { getInsightItemResolver } from './insights/items/registry.js';
import {
	load,
	type MediaExplorerItem
} from '../../../routes/settings/monitoring/status/media/+page.server.js';
import type { StorageInsightRecord } from '#lib/server/db/schema.js';

const OLD = '2026-01-01T00:00:00.000Z';

const serverTracks = [
	['1', 'Beyonce', 'Lemonade'],
	['2', 'Someone', 'Elsewhere']
].map(([serverItemId, artistName, albumName]) => ({
	serverId: 'server',
	serverItemId,
	title: 'One',
	itemType: 'track' as const,
	artistName,
	albumName,
	playCount: 0,
	lastSyncedAt: OLD
}));

beforeAll(async () => {
	const { db } = testDb;
	await db.insert(artists).values({ id: 'artist', name: 'Beyoncé' });
	for (const [id, title] of [
		['played', 'Lemonade'],
		['local-only', 'Renaissance']
	]) {
		await db.insert(mediaItems).values({ id: `item-${id}`, kind: 'music', title });
		await db
			.insert(albums)
			.values({ id, title, artistId: 'artist', mediaItemId: `item-${id}`, added: OLD });
	}
	await db.insert(tracks).values({ id: 'track', albumId: 'played', title: 'One' });
	await db.insert(trackFiles).values([
		{ albumId: 'played', trackId: 'track', relativePath: 'a.flac', format: 'FLAC', sizeBytes: 10 },
		{ albumId: 'played', trackId: 'track', relativePath: 'a.mp3', format: 'MP3', sizeBytes: 5 },
		{ albumId: 'local-only', relativePath: 'b.flac', format: 'FLAC', sizeBytes: 7 }
	]);
	await db.insert(mediaBrowserServers).values({
		id: 'server',
		name: 'Jellyfin',
		serverType: 'jellyfin',
		host: 'http://test',
		apiKey: 'key',
		enabled: true
	});
	await db.insert(mediaServerSyncedItems).values(serverTracks);
});

afterAll(() => destroyTestDb(testDb));

describe('music in storage status', () => {
	it('matches server albums ignoring accents, and reports each side', () => {
		const gaps = findMusicSyncGaps(db);
		expect(gaps.missingFromServer.map((album) => album.title)).toEqual(['Renaissance']);
		expect(gaps.untracked.map((album) => album.title)).toEqual(['Elsewhere']);
	});

	it('reports every album as missing when the server has no music', async () => {
		await db.delete(mediaServerSyncedItems);
		expect(findMusicSyncGaps(db).missingFromServer).toHaveLength(2);
		await db.insert(mediaServerSyncedItems).values(serverTracks);
	});

	it('flags an album with two files for one track', () => {
		expect(findDuplicateTrackAlbums(db)).toMatchObject([{ albumId: 'played', extraFiles: 1 }]);
	});

	it('includes unplayed albums in the insight and its item list', async () => {
		const [finding] = await new UnplayedRule().evaluate({
			db,
			now: new Date().toISOString()
		});
		expect(finding.itemCount).toBe(1);
		expect(finding.summary).toContain('1 Album');

		const result = await getInsightItemResolver('unplayed')({
			db,
			insight: { detailsJson: JSON.stringify(finding.details) } as StorageInsightRecord,
			page: 1,
			limit: 10
		});
		expect(result.items).toMatchObject([{ kind: 'album', href: '/library/music/played' }]);
	});

	it('grades files on disk against a profile', () => {
		const profile = {
			allowFallback: false,
			tiers: [{ kind: 'lossless', label: 'Lossless', lossless: true }]
		} as MusicQualityProfile;
		const file = { bitDepth: null, bitrateKbps: 320 };
		expect(fileMeetsProfile(profile, { ...file, format: 'FLAC' })).toBe(true);
		expect(fileMeetsProfile(profile, { ...file, format: 'MP3' })).toBe(false);
	});

	it('lists albums in the Media Explorer under the Music type', async () => {
		const data = (await load({
			url: new URL('http://test/?type=music&sort=title-asc'),
			parent: async () => ({})
		} as unknown as Parameters<typeof load>[0])) as Exclude<Awaited<ReturnType<typeof load>>, void>;
		expect(data.albumCount).toBe(2);
		expect(
			data.items.map((item: MediaExplorerItem) => [item.title, item.mediaType, item.fileSize])
		).toEqual([
			['Lemonade', 'music', 15],
			['Renaissance', 'music', 7]
		]);
	});
});
