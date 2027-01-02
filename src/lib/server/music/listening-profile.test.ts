import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { affinityOf, buildListeningProfile, creditPlay, tuneProfileRecency } =
	await import('./listening-profile.js');

const USER = 'user-a';

beforeAll(() => clearTestDb(testDb));
beforeEach(() => {
	clearTestDb(testDb);
	testDb.sqlite.exec('DELETE FROM "user"');
	seedFixture();
});
afterAll(() => destroyTestDb(testDb));

describe('creditPlay', () => {
	it('counts a completed or 95 percent session as a full play', () => {
		expect(
			creditPlay({ playCount: 2, positionMs: 950, durationMs: 1000, completed: false })
		).toMatchObject({ full: true, latestCredit: true, creditedSessions: 2, confidence: 'high' });
		expect(
			creditPlay({ playCount: 1, positionMs: 10, durationMs: 1000, completed: true })
		).toMatchObject({ full: true, creditedSessions: 1, confidence: 'high' });
	});

	it('drops only the latest session when it is below half the track', () => {
		// Bar is min(50% of 200 s, 4 min) = 100 s; 40 s is below it.
		expect(
			creditPlay({ playCount: 3, positionMs: 40_000, durationMs: 200_000, completed: false })
		).toMatchObject({
			full: false,
			latestCredit: false,
			creditedSessions: 2,
			confidence: 'low'
		});
	});

	it('caps the bar at four minutes for a long track', () => {
		// 50% of a 20 minute track is 10 minutes; the bar is four minutes.
		expect(
			creditPlay({ playCount: 1, positionMs: 250_000, durationMs: 1_200_000, completed: false })
		).toMatchObject({ latestCredit: true, creditedSessions: 1, confidence: 'medium' });
		expect(
			creditPlay({ playCount: 1, positionMs: 239_000, durationMs: 1_200_000, completed: false })
		).toMatchObject({ latestCredit: false, creditedSessions: 0, confidence: 'low' });
	});

	it('credits nothing when the duration is unknown and the play is not completed', () => {
		expect(
			creditPlay({ playCount: 3, positionMs: 42_000, durationMs: 0, completed: false })
		).toMatchObject({ full: false, latestCredit: false, creditedSessions: 2, confidence: 'low' });
	});

	it('normalises affinity against the top artist', () => {
		expect(affinityOf(10, 10)).toBe(1);
		expect(affinityOf(0, 10)).toBe(0);
		expect(affinityOf(2, 10)).toBeCloseTo(Math.log(3) / Math.log(11), 6);
	});
});

function seedFixture(): void {
	const now = new Date().toISOString();
	testDb.db
		.insert(schema.user)
		.values({
			id: USER,
			name: 'Tester',
			email: 'tester@example.test',
			createdAt: now,
			updatedAt: now
		})
		.run();
	testDb.db
		.insert(schema.mediaItems)
		.values([
			{ id: 'mi-1', kind: 'album', title: 'Discovery' },
			{ id: 'mi-2', kind: 'album', title: 'Platinum Collection' }
		])
		.run();
	testDb.db
		.insert(schema.artists)
		.values([
			{
				id: 'artist-daft',
				mbid: 'mbid-daft',
				name: 'Daft Punk',
				genres: ['electronic', 'disco']
			},
			{
				id: 'artist-adamo',
				mbid: 'mbid-adamo',
				name: 'Adamo',
				genres: ['chanson']
			}
		])
		.run();
	testDb.db
		.insert(schema.albums)
		.values([
			{ id: 'album-daft', mediaItemId: 'mi-1', artistId: 'artist-daft', title: 'Discovery' },
			{
				id: 'album-adamo',
				mediaItemId: 'mi-2',
				artistId: 'artist-adamo',
				title: 'Platinum Collection'
			}
		])
		.run();
	testDb.db
		.insert(schema.tracks)
		.values([
			{
				id: 'track-one',
				albumId: 'album-daft',
				title: 'One More Time',
				recordingMbid: 'rec-one',
				duration: 320,
				position: 1,
				trackNumber: 1
			},
			{
				id: 'track-aero',
				albumId: 'album-daft',
				title: 'Aerodynamic',
				recordingMbid: 'rec-aero',
				duration: 208,
				position: 2,
				trackNumber: 2
			},
			{
				id: 'track-daft-short',
				albumId: 'album-daft',
				title: 'Short Interlude',
				recordingMbid: 'rec-short',
				duration: 200,
				position: 3,
				trackNumber: 3
			},
			{
				id: 'track-neige',
				albumId: 'album-adamo',
				title: 'Tombe la neige',
				recordingMbid: 'rec-neige',
				duration: 172,
				position: 1,
				trackNumber: 1
			}
		])
		.run();
	testDb.db
		.insert(schema.musicPlayState)
		.values([
			{
				userId: USER,
				trackId: 'track-one',
				positionMs: 320_000,
				durationMs: 320_000,
				completed: true,
				playCount: 5,
				lastPlayedAt: '2026-12-30T10:00:00.000Z'
			},
			{
				userId: USER,
				trackId: 'track-aero',
				positionMs: 30_000,
				durationMs: 208_000,
				completed: false,
				playCount: 3,
				lastPlayedAt: '2026-12-30T11:00:00.000Z'
			},
			{
				userId: USER,
				trackId: 'track-daft-short',
				positionMs: 5_000,
				durationMs: 200_000,
				completed: false,
				playCount: 1,
				lastPlayedAt: '2026-12-30T12:00:00.000Z'
			},
			{
				userId: USER,
				trackId: 'track-neige',
				positionMs: 172_000,
				durationMs: 172_000,
				completed: true,
				playCount: 2,
				lastPlayedAt: '2026-12-29T12:00:00.000Z'
			}
		])
		.run();
}

describe('buildListeningProfile', () => {
	it('ranks credited artists and tracks and ignores a row below the bar', () => {
		const profile = buildListeningProfile(USER);
		expect(profile.totalRows).toBe(4);
		expect(profile.creditedRows).toBe(3);
		expect(profile.ignoredRows).toBe(1);
		expect(profile.creditedSessions).toBe(9);
		expect(profile.coldStart).toBe(false);

		expect(profile.artists.map((artist) => [artist.name, artist.creditedSessions])).toEqual([
			['Daft Punk', 7],
			['Adamo', 2]
		]);
		expect(profile.artists[0]).toMatchObject({ completedTracks: 1, affinity: 1 });
		expect(profile.artists[1].affinity).toBeCloseTo(Math.log(3) / Math.log(8), 3);

		expect(profile.tracks.map((track) => [track.title, track.creditedSessions])).toEqual([
			['One More Time', 5],
			['Tombe la neige', 2],
			['Aerodynamic', 2]
		]);
		expect(profile.tracks[0]).toMatchObject({ confidence: 'high', completed: true });
		expect(profile.tracks[2]).toMatchObject({ confidence: 'low', completed: false });
	});

	it('builds genre shares from artist tags with full coverage here', () => {
		const profile = buildListeningProfile(USER);
		expect(profile.genreCoverage).toBe(1);
		expect(profile.genres.map((genre) => genre.name).sort()).toEqual([
			'chanson',
			'disco',
			'electronic'
		]);
		const electronic = profile.genres.find((genre) => genre.name === 'electronic');
		expect(electronic).toMatchObject({ weight: 7 });
		expect(electronic?.share).toBeCloseTo(7 / 9, 3);
	});

	it('marks liked tracks and counts their credited sessions on the artist', () => {
		testDb.db
			.insert(schema.mediaLikes)
			.values({
				id: 'like-one',
				userId: USER,
				mediaKind: 'music-track',
				mediaId: 'track-one',
				createdAt: '2026-12-30T00:00:00.000Z'
			})
			.run();
		const profile = buildListeningProfile(USER);
		expect(profile.tracks.find((entry) => entry.trackId === 'track-one')?.liked).toBe(true);
		expect(profile.tracks.find((entry) => entry.trackId === 'track-neige')?.liked).toBeUndefined();
		// 5 of Daft Punk's 7 credited sessions sit on the liked track.
		expect(profile.artists.find((entry) => entry.name === 'Daft Punk')?.likedSessions).toBe(5);
		expect(profile.artists.find((entry) => entry.name === 'Adamo')?.likedSessions).toBe(0);
	});

	it('reports a cold start when no credited artist has an MBID', () => {
		testDb.db.update(schema.artists).set({ mbid: null }).run();
		const profile = buildListeningProfile(USER);
		expect(profile.artists).toHaveLength(2);
		expect(profile.coldStart).toBe(true);
	});
});

describe('tuneProfileRecency', () => {
	const NOW = new Date('2026-06-01T00:00:00.000Z');
	const OLD = '2026-01-01T00:00:00.000Z';
	const FRESH = '2026-05-31T00:00:00.000Z';
	const daysAgo = (iso: string) => (NOW.getTime() - new Date(iso).getTime()) / 86_400_000;
	const profile = {
		userId: 'u',
		generatedAt: NOW.toISOString(),
		totalRows: 2,
		creditedRows: 2,
		ignoredRows: 0,
		creditedSessions: 9,
		artists: [
			{
				artistId: 'artist-old',
				name: 'Old Heavy',
				mbid: 'mbid-old',
				genres: [],
				creditedSessions: 6,
				completedTracks: 2,
				lastPlayedAt: OLD,
				affinity: 1
			},
			{
				artistId: 'artist-new',
				name: 'New Light',
				mbid: 'mbid-new',
				genres: [],
				creditedSessions: 3,
				completedTracks: 1,
				lastPlayedAt: FRESH,
				affinity: 0.7
			}
		],
		tracks: [
			{
				trackId: 'track-old',
				title: 'Old Track',
				artistId: 'artist-old',
				artistName: 'Old Heavy',
				artistMbid: 'mbid-old',
				albumId: 'album-old',
				albumTitle: 'Old Album',
				recordingMbid: 'rec-old',
				durationSec: 200,
				creditedSessions: 6,
				playCount: 6,
				completed: true,
				confidence: 'high' as const,
				lastPlayedAt: OLD
			},
			{
				trackId: 'track-new',
				title: 'New Track',
				artistId: 'artist-new',
				artistName: 'New Light',
				artistMbid: 'mbid-new',
				albumId: 'album-new',
				albumTitle: 'New Album',
				recordingMbid: 'rec-new',
				durationSec: 200,
				creditedSessions: 3,
				playCount: 3,
				completed: true,
				confidence: 'high' as const,
				lastPlayedAt: FRESH
			}
		],
		genres: [],
		genreCoverage: 0,
		coldStart: false
	};

	it('returns the same profile at 0 (pure all-time)', () => {
		expect(tuneProfileRecency(profile, 0, NOW)).toBe(profile);
	});

	it('re-ranks toward recent plays at 100 with a 30 day half-life', () => {
		const tuned = tuneProfileRecency(profile, 100, NOW);

		expect(tuned.artists.map((artist) => artist.name)).toEqual(['New Light', 'Old Heavy']);
		expect(tuned.artists[0].weight).toBeCloseTo(3 * Math.pow(0.5, daysAgo(FRESH) / 30), 2);
		expect(tuned.artists[1].weight).toBeCloseTo(6 * Math.pow(0.5, daysAgo(OLD) / 30), 2);
		// Raw counts survive for display and reasons.
		expect(tuned.artists[1].creditedSessions).toBe(6);
		expect(tuned.artists[0].affinity).toBe(1);
		expect(tuned.tracks.map((track) => track.title)).toEqual(['New Track', 'Old Track']);
	});

	it('doubles a liked track weight and lifts its artist by the liked sessions', () => {
		const likedProfile = {
			...profile,
			artists: [
				{ ...profile.artists[0], likedSessions: 0 },
				{ ...profile.artists[1], likedSessions: 3 }
			],
			tracks: [{ ...profile.tracks[0] }, { ...profile.tracks[1], liked: true }]
		};
		const tuned = tuneProfileRecency(likedProfile, 50, NOW);
		const newTrack = tuned.tracks.find((track) => track.title === 'New Track');
		const newArtist = tuned.artists.find((artist) => artist.name === 'New Light');
		expect(newTrack?.weight).toBeCloseTo(6 * (0.5 + 0.5 * Math.pow(0.5, daysAgo(FRESH) / 30)), 2);
		expect(newArtist?.weight).toBeCloseTo(6 * (0.5 + 0.5 * Math.pow(0.5, daysAgo(FRESH) / 30)), 2);

		// A like still counts at 0 (all-time), so the profile is tuned, not returned as-is.
		const allTime = tuneProfileRecency(likedProfile, 0, NOW);
		expect(allTime).not.toBe(likedProfile);
		expect(allTime.tracks.find((track) => track.title === 'New Track')?.weight).toBeCloseTo(6, 2);
		expect(allTime.artists.find((artist) => artist.name === 'New Light')?.weight).toBeCloseTo(6, 2);
	});

	it('mixes all-time and recent evenly at 50', () => {
		const tuned = tuneProfileRecency(profile, 50, NOW);

		expect(tuned.artists[0].name).toBe('Old Heavy');
		expect(tuned.artists[0].weight).toBeCloseTo(
			6 * (0.5 + 0.5 * Math.pow(0.5, daysAgo(OLD) / 30)),
			2
		);
		expect(tuned.artists[1].weight).toBeCloseTo(
			3 * (0.5 + 0.5 * Math.pow(0.5, daysAgo(FRESH) / 30)),
			2
		);
	});
});
