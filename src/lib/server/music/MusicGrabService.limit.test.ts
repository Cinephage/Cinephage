import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import type { MusicQualityProfile } from './parse-release.js';

/**
 * The search list is cut to its limit. A grab names its release by guid and
 * has to find it wherever it ranks: the track and artist lists show releases
 * that the album list cuts.
 */
const testDb: TestDatabase = createTestDb();

const isBlocklisted = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search: async () => ({ releases: RELEASES, indexerResults: [], searchTimeMs: 0 })
	})
}));
vi.mock('#lib/server/blocklist/BlocklistService.js', () => ({
	blocklistService: {
		getBlockedIdentifiers: async () => ({ blockedHashes: new Set(), blockedTitles: new Set() }),
		isBlocklisted
	}
}));
vi.mock('./MusicProfileService.js', () => ({
	musicProfileService: { resolveForAlbum: () => PROFILE }
}));

const { musicSearchService } = await import('./MusicSearchService.js');
const { musicGrabService } = await import('./MusicGrabService.js');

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

function release(title: string, guid: string) {
	return { title, guid, protocol: 'usenet', categories: [3010] };
}

/** One more than the album list shows, and the profile ranks the wanted one last. */
const RELEASES = [
	release('Example Band - Paper Harbor MP3 192', 'wanted'),
	...Array.from({ length: 30 }, (_, i) =>
		release(`Example Band - Paper Harbor MP3 320 (${i})`, `better-${i}`)
	)
];

beforeAll(() => {
	testDb.db.insert(schema.artists).values({ id: 'artist-1', name: 'Example Band' }).run();
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: 'mi-1', kind: 'album', title: 'Paper Harbor' })
		.run();
	testDb.db
		.insert(schema.albums)
		.values({ id: 'album-1', mediaItemId: 'mi-1', artistId: 'artist-1', title: 'Paper Harbor' })
		.run();
});

afterAll(() => destroyTestDb(testDb));

describe('grabbing a release by guid', () => {
	it('finds it below the cut of the album list', async () => {
		const listed = await musicSearchService.searchForAlbum('album-1');
		expect(listed.candidates).toHaveLength(30);
		expect(listed.candidates.map((candidate) => candidate.guid)).not.toContain('wanted');

		// The blocklist check is the first thing a grab does with the release it
		// found, so this refusal shows that it was found.
		isBlocklisted.mockResolvedValue({ blocked: true, reason: 'found, then stopped' });

		await expect(musicGrabService.grabAlbum('album-1', { releaseGuid: 'wanted' })).rejects.toThrow(
			'found, then stopped'
		);
		expect(isBlocklisted).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Example Band - Paper Harbor MP3 192' }),
			{ albumId: 'album-1' }
		);
	});
});
