import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

// Delivery needs a live server; the engine and the rows are what this file tests.
vi.mock('#lib/server/notifications/mediabrowser/MediaBrowserManager.js', () => ({
	getMediaBrowserManager: () => ({
		getEnabledServers: async () => []
	})
}));

const {
	DEFAULT_MIX_SETTINGS,
	listMixes,
	loadMixCandidates,
	readMixSettings,
	regenerateDailyMixes,
	startRadio,
	writeMixSettings
} = await import('./service.js');

const NOW = new Date().toISOString();
const PLAYED_AT = new Date(Date.now() - 10 * 86_400_000).toISOString();

function seedServer(): string {
	const id = 'server-1';
	testDb.db
		.insert(schema.mediaBrowserServers)
		.values({
			id,
			name: 'Jellyfin',
			serverType: 'jellyfin',
			host: 'http://127.0.0.1:8096',
			apiKey: 'x'
		})
		.run();
	return id;
}

let counter = 0;

/** One artist with `played` listened tracks and `unplayed` deep cuts, all playable. */
function seedArtist(
	serverId: string,
	name: string,
	played: number,
	unplayed: number
): { artistId: string; albumId: string } {
	counter++;
	const artistId = `artist-${counter}`;
	const albumId = `album-${counter}`;
	const mediaItemId = `mi-${counter}`;

	testDb.db
		.insert(schema.mediaItems)
		.values({ id: mediaItemId, kind: 'album', title: `${name} album` })
		.run();
	testDb.db.insert(schema.artists).values({ id: artistId, name }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: albumId,
			mediaItemId,
			artistId,
			title: `${name} album`,
			year: 2001,
			genres: ['hip hop']
		})
		.run();

	for (let i = 0; i < played + unplayed; i++) {
		const trackId = `${artistId}-track-${i}`;
		const isPlayed = i < played;
		testDb.db
			.insert(schema.tracks)
			.values({
				id: trackId,
				albumId,
				title: `${name} song ${i}`,
				discNumber: 1,
				trackNumber: i + 1,
				position: i + 1,
				duration: 200
			})
			.run();
		testDb.db
			.insert(schema.mediaServerSyncedItems)
			.values({
				id: `synced-${trackId}`,
				serverId,
				serverItemId: `srv-${trackId}`,
				title: `${name} song ${i}`,
				artistName: name,
				albumName: `${name} album`,
				itemType: 'track',
				trackId,
				playCount: isPlayed ? 3 : 0,
				lastPlayedDate: isPlayed ? PLAYED_AT : null,
				duration: 200,
				lastSyncedAt: NOW
			})
			.run();
	}

	return { artistId, albumId };
}

describe('music mixes service', () => {
	beforeEach(() => {
		clearTestDb(testDb);
	});

	it('defaults its options when nothing is stored', () => {
		expect(readMixSettings()).toEqual(DEFAULT_MIX_SETTINGS);
	});

	it('clamps stored options to what the engine can honour', () => {
		testDb.db
			.insert(schema.settings)
			.values({
				key: 'music_mixes',
				value: JSON.stringify({ mixCount: 99, tracksPerMix: 400, familiarShare: 5 })
			})
			.run();

		const settings = readMixSettings();
		expect(settings.mixCount).toBe(12);
		expect(settings.tracksPerMix).toBe(100);
		expect(settings.familiarShare).toBe(1);
		expect(settings.deliver).toBe(DEFAULT_MIX_SETTINGS.deliver);
	});

	it('merges a partial settings write instead of replacing the row', () => {
		writeMixSettings({ mixCount: 4 });
		writeMixSettings({ tracksPerMix: 15 });

		const settings = readMixSettings();
		expect(settings.mixCount).toBe(4);
		expect(settings.tracksPerMix).toBe(15);
	});

	it('treats only linked server items as playable candidates', () => {
		const serverId = seedServer();
		const { albumId } = seedArtist(serverId, 'Chris Webby', 2, 1);

		// A track the library holds but the server never reported: no join, no mix.
		testDb.db
			.insert(schema.tracks)
			.values({
				id: 'orphan',
				albumId,
				title: 'Orphan',
				discNumber: 1,
				trackNumber: 9,
				duration: 200
			})
			.run();

		const candidates = loadMixCandidates();
		expect(candidates).toHaveLength(3);
		expect(candidates.every((candidate) => candidate.serverItemId.startsWith('srv-'))).toBe(true);
		expect(candidates.filter((candidate) => candidate.playCount > 0)).toHaveLength(2);
	});

	it('writes the mixes, their items, and reproduces them on a second run', async () => {
		const serverId = seedServer();
		seedArtist(serverId, 'Chris Webby', 6, 6);
		seedArtist(serverId, 'Bill Haley', 4, 8);
		writeMixSettings({ mixCount: 2, tracksPerMix: 10, deliver: false });

		const first = await regenerateDailyMixes();
		expect(first.mixes).toBe(2);
		expect(first.tracks).toBeGreaterThan(0);

		const firstView = listMixes();
		const second = await regenerateDailyMixes();
		expect(second.mixes).toBe(2);
		// The stamp moves; the sequence must not.
		expect(
			listMixes().map((mix) => ({
				name: mix.name,
				items: mix.items.map((item) => `${item.position}:${item.trackId}:${item.bucket}`)
			}))
		).toEqual(
			firstView.map((mix) => ({
				name: mix.name,
				items: mix.items.map((item) => `${item.position}:${item.trackId}:${item.bucket}`)
			}))
		);
		expect(new Set(firstView.map((mix) => mix.name))).toEqual(
			new Set(['Daily Mix 1', 'Daily Mix 2'])
		);
		expect(firstView[0].items[0].bucket).toMatch(/familiar|novel|explore/);
	});


	it('builds a radio around a track and keeps it out of the daily list', async () => {
		const serverId = seedServer();
		seedArtist(serverId, 'Chris Webby', 4, 8);
		writeMixSettings({ mixCount: 2, tracksPerMix: 10, deliver: false });

		const firstTrack = testDb.db.select().from(schema.tracks).all()[0];
		const result = await startRadio({ trackId: firstTrack.id });

		expect(result.mix).not.toBeNull();
		expect(result.mix?.name).toBe('Radio · Chris Webby');
		expect(result.mix?.items.length).toBeGreaterThan(0);
		expect(result.mix?.items[0].trackId).toBe(firstTrack.id);
		expect(listMixes().map((mix) => mix.name)).not.toContain('Radio · Chris Webby');
		expect(listMixes('radio').map((mix) => mix.name)).toEqual(['Radio · Chris Webby']);
	});

	it('refuses a seed the media server cannot play', async () => {
		const serverId = seedServer();
		seedArtist(serverId, 'Chris Webby', 2, 2);
		writeMixSettings({ deliver: false });

		const result = await startRadio({ artistId: 'not-in-library' });
		expect(result.mix).toBeNull();
		expect(result.errors[0]).toMatch(/no playable track/i);
	});

	it('retires a mix when the requested count shrinks', async () => {
		const serverId = seedServer();
		seedArtist(serverId, 'Chris Webby', 6, 6);
		seedArtist(serverId, 'Bill Haley', 4, 8);
		writeMixSettings({ mixCount: 2, tracksPerMix: 10, deliver: false });
		await regenerateDailyMixes();

		writeMixSettings({ mixCount: 1 });
		await regenerateDailyMixes();

		expect(listMixes().map((mix) => mix.name)).toEqual(['Daily Mix 1']);
	});
});
