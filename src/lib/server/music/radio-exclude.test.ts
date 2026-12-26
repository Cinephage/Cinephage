import { describe, expect, it, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';

const { fetchDeezerArtistSupplement } = vi.hoisted(() => ({
	fetchDeezerArtistSupplement: vi.fn()
}));

vi.mock('./detail.js', () => ({ fetchDeezerArtistSupplement }));
vi.mock('./similar-artists.js', () => ({
	similarArtists: { artistsFor: vi.fn(async () => null) }
}));

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { getRadio } = await import('./radio.js');
const { similarArtists } = await import('./similar-artists.js');

function seedArtist(id: string, name: string, genres: string[], mbid: string): void {
	testDb.db.insert(schema.artists).values({ id, name, genres, mbid }).run();
}

function seedAlbum(artistId: string, trackCount: number): void {
	const albumId = `album-${artistId}`;
	const mediaItemId = `mi-${artistId}`;
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: mediaItemId, kind: 'album', title: albumId })
		.run();
	testDb.db
		.insert(schema.albums)
		.values({ id: albumId, mediaItemId, artistId, title: albumId, hasFile: true })
		.run();
	for (let index = 0; index < trackCount; index += 1) {
		testDb.db
			.insert(schema.tracks)
			.values({
				id: `${artistId}-t${index}`,
				albumId,
				title: `${artistId} song ${index}`,
				position: index + 1,
				trackNumber: index + 1,
				duration: 180,
				hasFile: true
			})
			.run();
	}
}

beforeAll(() => {
	clearTestDb(testDb);
	seedArtist('seed', 'Seed Band', ['rock'], 'mb-seed');
	seedArtist('sim', 'Sim Artist', ['jazz'], 'mb-sim');
	seedArtist('genre', 'Genre Band', ['rock'], 'mb-genre');
	seedArtist('other', 'Other Band', ['polka'], 'mb-other');
	seedAlbum('seed', 6);
	seedAlbum('sim', 5);
	seedAlbum('genre', 5);
	seedAlbum('other', 3);
});

beforeEach(() => {
	vi.mocked(fetchDeezerArtistSupplement).mockReset();
	vi.mocked(fetchDeezerArtistSupplement).mockResolvedValue({
		deezerId: null,
		fans: null,
		imageUrl: null,
		similarArtists: [{ deezerId: 1, name: 'Sim Artist', imageUrl: null }]
	});
	vi.mocked(similarArtists.artistsFor).mockReset();
	vi.mocked(similarArtists.artistsFor).mockResolvedValue(null);
});

afterAll(() => destroyTestDb(testDb));

function artistCounts(entries: Array<{ artistId: string }>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const entry of entries) counts.set(entry.artistId, (counts.get(entry.artistId) ?? 0) + 1);
	return counts;
}

describe('getRadio pools, caps and exclusions', () => {
	it('opens with the seed artist, pulls similar and genre artists, and caps every artist', async () => {
		const outcome = await getRadio('artist', 'seed', 30, { dateKey: '2026-12-25' });
		expect(outcome.status).toBe('ok');
		if (outcome.status !== 'ok') return;
		const entries = outcome.radio.entries;
		expect(entries[0].artistId).toBe('seed');
		expect(entries.map((entry) => entry.artistId)).toContain('sim');
		expect(entries.map((entry) => entry.artistId)).toContain('genre');
		expect(entries.map((entry) => entry.artistId)).not.toContain('other');
		const counts = artistCounts(entries);
		expect(counts.get('seed')).toBeLessThanOrEqual(4);
		expect(counts.get('sim')).toBeLessThanOrEqual(2);
		expect(counts.get('genre')).toBeLessThanOrEqual(2);
		expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
	});

	it('honours excludeTrackIds and excludeArtistIds and keeps a stable order', async () => {
		const first = await getRadio('artist', 'seed', 30, { dateKey: '2026-12-25' });
		expect(first.status).toBe('ok');
		if (first.status !== 'ok') return;
		const again = await getRadio('artist', 'seed', 30, { dateKey: '2026-12-25' });
		expect(again.status).toBe('ok');
		if (again.status !== 'ok') return;
		expect(again.radio.entries.map((entry) => entry.id)).toEqual(
			first.radio.entries.map((entry) => entry.id)
		);

		const excluded = [first.radio.entries[0].id];
		const next = await getRadio('artist', 'seed', 30, {
			dateKey: '2026-12-25',
			excludeTrackIds: excluded
		});
		expect(next.status).toBe('ok');
		if (next.status !== 'ok') return;
		expect(next.radio.entries.map((entry) => entry.id)).not.toContain(excluded[0]);

		const noSimilar = await getRadio('artist', 'seed', 30, {
			dateKey: '2026-12-25',
			excludeArtistIds: ['sim']
		});
		expect(noSimilar.status).toBe('ok');
		if (noSimilar.status !== 'ok') return;
		expect(noSimilar.radio.entries.map((entry) => entry.artistId)).not.toContain('sim');
	});

	it('leads a track station with the exact seed track', async () => {
		const outcome = await getRadio('track', 'seed-t3', 30, { dateKey: '2026-12-25' });
		expect(outcome.status).toBe('ok');
		if (outcome.status !== 'ok') return;
		expect(outcome.radio.seed).toEqual({ kind: 'track', id: 'seed-t3', name: 'seed song 3' });
		expect(outcome.radio.entries[0].id).toBe('seed-t3');
	});

	it('serves the station in pages until the pools run dry', async () => {
		const seen = new Set<string>();
		let guard = 0;
		for (;;) {
			const page = await getRadio('artist', 'seed', 30, {
				dateKey: '2026-12-25',
				excludeTrackIds: [...seen]
			});
			expect(page.status).toBe('ok');
			if (page.status !== 'ok') return;
			expect(page.radio.entries.length).toBeLessThanOrEqual(30);
			for (const entry of page.radio.entries) {
				expect(seen.has(entry.id)).toBe(false);
				seen.add(entry.id);
			}
			if (page.radio.entries.length === 0) break;
			guard += 1;
			expect(guard).toBeLessThan(6);
		}
		expect(seen.size).toBeGreaterThan(8);
	});

	it('uses ListenBrainz neighbours first and skips the Deezer lookup', async () => {
		vi.mocked(similarArtists.artistsFor).mockResolvedValue([
			{ mbid: 'mb-sim', name: 'Sim Artist', score: 99 }
		]);
		vi.mocked(fetchDeezerArtistSupplement).mockResolvedValue({
			deezerId: null,
			fans: null,
			imageUrl: null,
			similarArtists: [{ deezerId: 2, name: 'Other Band', imageUrl: null }]
		});
		const outcome = await getRadio('artist', 'seed', 30, { dateKey: '2026-12-25' });
		expect(outcome.status).toBe('ok');
		if (outcome.status !== 'ok') return;
		const artists = outcome.radio.entries.map((entry) => entry.artistId);
		expect(artists).toContain('sim');
		expect(artists).not.toContain('other');
		expect(fetchDeezerArtistSupplement).not.toHaveBeenCalled();
	});
});
