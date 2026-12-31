import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import type { MusicQualityProfile } from './parse-release.js';
import type { MusicReleaseCandidate } from './MusicSearchService.js';

/**
 * The general indexer search orders for video and cuts at its own `limit`, so
 * the music search has to grade everything first and cut its own list.
 */
const testDb: TestDatabase = createTestDb();

const search = vi.hoisted(() => vi.fn());
const getBlockedIdentifiers = vi.hoisted(() => vi.fn());
const soulseekSearchForAlbum = vi.hoisted(() => vi.fn());
const grabAlbum = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({ search })
}));
vi.mock('#lib/server/blocklist/BlocklistService.js', () => ({
	blocklistService: { getBlockedIdentifiers }
}));
vi.mock('./soulseek/SoulseekSearch.js', () => ({
	soulseekSearchService: { searchForAlbum: soulseekSearchForAlbum }
}));
// Soulseek is only asked when a client for it is configured.
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({ getClientForProtocol: async () => ({}) })
}));

vi.mock('./MusicGrabService.js', () => ({ musicGrabService: { grabAlbum } }));
vi.mock('./MusicProfileService.js', () => ({
	musicProfileService: { resolveForAlbum: () => PROFILE }
}));

const { musicSearchService } = await import('./MusicSearchService.js');
const { autoSearchAlbum } = await import('./MusicAutoSearch.js');

const PROFILE: MusicQualityProfile = {
	id: 'lossy',
	name: 'Lossy',
	allowFallback: true,
	formatScores: {},
	tiers: [
		{ label: 'MP3 320', formats: ['mp3'], minBitrateKbps: 320 },
		{ label: 'MP3', formats: ['mp3'] }
	]
};

function release(title: string) {
	return { title, guid: title, protocol: 'usenet', categories: [3000] };
}

/** In the general search's order: what the profile wants comes last. */
const RELEASES = [
	release('Example Band - Paper Harbor FLAC'),
	release('Other Group - Unrelated Record MP3 320'),
	release('Example Band - Paper Harbor MP3 320 BLOCKED'),
	release('Example Band - Paper Harbor MP3 192'),
	release('Example Band - Paper Harbor MP3 320')
];

const titles = (result: { candidates: MusicReleaseCandidate[] }) =>
	result.candidates.map((candidate) => candidate.title);

beforeAll(() => {
	testDb.db
		.insert(schema.artists)
		.values({ id: 'artist-1', name: 'Example Band', mbid: 'mbid-artist-1' })
		.run();
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: 'mi-1', kind: 'album', title: 'Paper Harbor' })
		.run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album-1',
			mediaItemId: 'mi-1',
			artistId: 'artist-1',
			title: 'Paper Harbor',
			mbid: 'mbid-album-1'
		})
		.run();
	testDb.db
		.insert(schema.tracks)
		.values({ id: 'track-1', albumId: 'album-1', title: 'Lantern' })
		.run();
});

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	search.mockReset();
	// Like the general search: everything, unless the criteria carry a limit.
	search.mockImplementation(async (criteria: { limit?: number }) => ({
		releases: criteria.limit ? RELEASES.slice(0, criteria.limit) : RELEASES,
		indexerResults: [],
		searchTimeMs: 0
	}));
	getBlockedIdentifiers.mockResolvedValue({
		blockedHashes: new Set(),
		blockedTitles: new Set(['Example Band - Paper Harbor MP3 320 BLOCKED'])
	});
});

describe('music search limit', () => {
	it('cuts an album search after grading, blocklist and relevance', async () => {
		const result = await musicSearchService.searchForAlbum('album-1', {
			limit: 2,
			profile: PROFILE
		});

		expect(titles(result)).toEqual([
			'Example Band - Paper Harbor MP3 320',
			'Example Band - Paper Harbor MP3 192'
		]);
		// The counts shown with the list: all found, matching the title, offered.
		expect(result.meta).toMatchObject({ afterDedup: 5, afterFiltering: 4, afterEnrichment: 2 });
	});

	it('does not count Soulseek answers against the limit', async () => {
		soulseekSearchForAlbum.mockResolvedValue({
			candidates: [
				{
					title: 'Example Band - Paper Harbor (shared folder)',
					protocol: 'soulseek',
					relevance: 1,
					accepted: false
				}
			],
			requests: new Map()
		});

		const result = await musicSearchService.searchForAlbum('album-1', {
			limit: 1,
			profile: PROFILE,
			soulseek: true
		});

		expect(titles(result)).toEqual([
			'Example Band - Paper Harbor MP3 320',
			'Example Band - Paper Harbor (shared folder)'
		]);
	});

	it('lets the automatic search check the artist name before anything is cut', async () => {
		const others = Array.from({ length: 30 }, (_, i) =>
			release(`Other ${i} - Paper Harbor MP3 320`)
		);
		search.mockImplementation(async () => ({
			releases: [release('Example Band - Paper Harbor MP3 192'), ...others],
			indexerResults: [],
			searchTimeMs: 0
		}));
		grabAlbum.mockResolvedValue({ title: 'grabbed', size: 1 });

		const result = await autoSearchAlbum({
			id: 'album-1',
			title: 'Paper Harbor',
			artistName: 'Example Band'
		});

		expect(result.grabbed).toBe(true);
		expect(grabAlbum.mock.calls[0][1].candidate.title).toBe('Example Band - Paper Harbor MP3 192');
	});

	it('cuts a track search after grading, blocklist and relevance', async () => {
		const result = await musicSearchService.searchForTrack('track-1', {
			limit: 1,
			profile: PROFILE
		});

		expect(titles(result)).toEqual(['Example Band - Paper Harbor MP3 320']);
		// Counted as in the album search: all found, matching the title, offered.
		expect(result.meta).toMatchObject({ afterDedup: 5, afterFiltering: 4, afterEnrichment: 1 });
	});

	it('cuts an artist search after filing, grading and blocklist', async () => {
		const result = await musicSearchService.searchForArtist('artist-1', {
			limit: 2,
			profile: PROFILE
		});

		expect(titles(result)).toEqual([
			'Example Band - Paper Harbor MP3 320',
			'Example Band - Paper Harbor MP3 192'
		]);
		expect(result.meta).toMatchObject({ afterDedup: 5, afterFiltering: 4, afterEnrichment: 2 });
		// Four releases are filed under the one album: its blocklist is read once.
		expect(getBlockedIdentifiers).toHaveBeenCalledTimes(1);
		expect(getBlockedIdentifiers).toHaveBeenCalledWith(undefined, undefined, 'album-1');
	});
});
