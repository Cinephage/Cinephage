import { describe, expect, it } from 'vitest';
import {
	DEFAULT_MIX_OPTIONS,
	planDailyMixes,
	playWeight,
	type MixCandidate,
	type MixOptions
} from './generate.js';

const NOW = new Date('2026-11-28T12:00:00.000Z');

let counter = 0;

function track(overrides: Partial<MixCandidate>): MixCandidate {
	counter++;
	return {
		trackId: `t${counter}`,
		title: `Track ${counter}`,
		artistId: 'artist-a',
		artistName: 'Artist A',
		albumId: `album-${counter}`,
		albumTitle: `Album ${counter}`,
		year: 2001,
		genre: null,
		serverItemId: `srv-${counter}`,
		playCount: 0,
		lastPlayedAt: null,
		...overrides
	};
}

/** An artist with `played` listened tracks and `unplayed` deep cuts. */
function artistTracks(
	artistId: string,
	artistName: string,
	played: number,
	unplayed: number,
	options: { albumPerTrack?: boolean; genre?: string | null } = {}
): MixCandidate[] {
	const tracks: MixCandidate[] = [];
	for (let i = 0; i < played; i++) {
		tracks.push(
			track({
				artistId,
				artistName,
				albumId: options.albumPerTrack ? `${artistId}-album-${i}` : `${artistId}-album`,
				genre: options.genre ?? null,
				playCount: 3,
				lastPlayedAt: '2026-11-01T12:00:00.000Z'
			})
		);
	}
	for (let i = 0; i < unplayed; i++) {
		tracks.push(
			track({
				artistId,
				artistName,
				albumId: options.albumPerTrack ? `${artistId}-deep-${i}` : `${artistId}-deep`,
				genre: options.genre ?? null
			})
		);
	}
	return tracks;
}

const OPTS: MixOptions = { ...DEFAULT_MIX_OPTIONS, mixCount: 3, tracksPerMix: 20 };

describe('planDailyMixes', () => {
	it('builds one mix per top artist, capped by mixCount', () => {
		const candidates = [
			...artistTracks('a', 'A', 5, 5),
			...artistTracks('b', 'B', 4, 4),
			...artistTracks('c', 'C', 3, 3),
			...artistTracks('d', 'D', 2, 2)
		];
		const plans = planDailyMixes(candidates, OPTS, 'user|2026-11-28', NOW);
		expect(plans).toHaveLength(3);
		expect(plans.map((plan) => plan.name)).toEqual(['Daily Mix 1', 'Daily Mix 2', 'Daily Mix 3']);
		expect(plans[0].seedArtistId).toBe('a');
	});

	it('is stable for a seed and different for the next day', () => {
		const candidates = [
			...artistTracks('a', 'A', 8, 8, { albumPerTrack: true }),
			...artistTracks('b', 'B', 8, 8, { albumPerTrack: true })
		];
		const first = planDailyMixes(candidates, OPTS, 'user|2026-11-28', NOW);
		const again = planDailyMixes(candidates, OPTS, 'user|2026-11-28', NOW);
		const tomorrow = planDailyMixes(candidates, OPTS, 'user|2026-11-29', NOW);

		expect(again).toEqual(first);
		expect(tomorrow[0].tracks.map((entry) => entry.trackId)).not.toEqual(
			first[0].tracks.map((entry) => entry.trackId)
		);
	});

	it('never serves the same track in two mixes', () => {
		const candidates = [
			...artistTracks('a', 'A', 10, 10),
			...artistTracks('b', 'B', 10, 10),
			...artistTracks('c', 'C', 10, 10)
		];
		const plans = planDailyMixes(candidates, OPTS, 'seed', NOW);
		const ids = plans.flatMap((plan) => plan.tracks.map((entry) => entry.trackId));
		expect(new Set(ids).size).toBe(ids.length);
	});

	it('mixes the familiar, the deep cut and the neighbour into one list', () => {
		const candidates = [
			...artistTracks('a', 'A', 10, 10),
			...artistTracks('b', 'B', 5, 5, { genre: 'hip hop' }),
			...artistTracks('c', 'C', 5, 5, { genre: 'hip hop' })
		];
		const [mix] = planDailyMixes(candidates, OPTS, 'seed', NOW);
		const buckets = new Set(mix.tracks.map((entry) => entry.bucket));
		expect(buckets.has('familiar')).toBe(true);
		expect(buckets.has('novel')).toBe(true);
		expect(buckets.has('explore')).toBe(true);
	});

	it('does not put two tracks of one album back to back', () => {
		const candidates = [
			...artistTracks('a', 'A', 12, 12, { albumPerTrack: true }),
			...artistTracks('b', 'B', 6, 6, { albumPerTrack: true })
		];
		const [mix] = planDailyMixes(candidates, OPTS, 'seed', NOW);
		const byId = new Map(candidates.map((candidate) => [candidate.trackId, candidate]));
		for (let i = 1; i < mix.tracks.length; i++) {
			const previous = byId.get(mix.tracks[i - 1].trackId);
			const current = byId.get(mix.tracks[i].trackId);
			expect(current?.albumId).not.toBe(previous?.albumId);
		}
	});

	it('holds back what was played in the last two days', () => {
		const playedYesterday = track({
			trackId: 'yesterday',
			playCount: 4,
			lastPlayedAt: '2026-11-27T12:00:00.000Z'
		});
		const playedLastMonth = track({
			trackId: 'last-month',
			playCount: 4,
			lastPlayedAt: '2026-10-20T12:00:00.000Z'
		});
		const candidates = [playedYesterday, playedLastMonth, ...artistTracks('a', 'A', 2, 12)];
		const [mix] = planDailyMixes(candidates, OPTS, 'seed', NOW);
		const ids = mix.tracks.map((entry) => entry.trackId);
		expect(ids).toContain('last-month');
		expect(ids).not.toContain('yesterday');
	});

	it('drops a track the media server cannot play', () => {
		const unplayable = track({ trackId: 'no-server', serverItemId: '' });
		const candidates = [unplayable, ...artistTracks('a', 'A', 3, 3)];
		const [mix] = planDailyMixes(candidates, OPTS, 'seed', NOW);
		expect(mix.tracks.map((entry) => entry.trackId)).not.toContain('no-server');
	});

	it('respects the per-artist cap', () => {
		const candidates = [
			...artistTracks('a', 'A', 30, 30, { albumPerTrack: true }),
			...artistTracks('b', 'B', 5, 5)
		];
		const plans = planDailyMixes(candidates, { ...OPTS, maxTracksPerArtist: 4 }, 'seed', NOW);
		const perArtist = new Map<string, number>();
		for (const plan of plans) {
			for (const entry of plan.tracks) {
				const candidate = candidates.find((item) => item.trackId === entry.trackId);
				const next = (perArtist.get(candidate!.artistId) ?? 0) + 1;
				perArtist.set(candidate!.artistId, next);
			}
		}
		for (const count of perArtist.values()) {
			expect(count).toBeLessThanOrEqual(8); // 4 per mix across 2 mixes
		}
	});

	it('explains an explored track by the artist it came from', () => {
		const candidates = [
			...artistTracks('a', 'A', 6, 2),
			...artistTracks('b', 'B', 2, 10, { genre: 'rock' }),
			...artistTracks('c', 'C', 2, 10, { genre: 'rock' })
		];
		const [mix] = planDailyMixes(candidates, { ...OPTS, tracksPerMix: 24 }, 'seed', NOW);
		const explored = mix.tracks.filter((entry) => entry.bucket === 'explore');
		expect(explored.length).toBeGreaterThan(0);
		expect(explored.every((entry) => entry.reasonArtist !== 'A')).toBe(true);
	});

	it('returns no mixes when nothing is playable', () => {
		expect(planDailyMixes([], OPTS, 'seed', NOW)).toEqual([]);
	});

	it('reaches the requested length when the library allows it', () => {
		const candidates = [
			...artistTracks('a', 'A', 10, 10, { albumPerTrack: true }),
			...artistTracks('b', 'B', 10, 10, { albumPerTrack: true }),
			...artistTracks('c', 'C', 10, 10, { albumPerTrack: true })
		];
		const [mix] = planDailyMixes(candidates, { ...OPTS, tracksPerMix: 12 }, 'seed', NOW);
		expect(mix.tracks.length).toBe(12);
	});
});

describe('playWeight', () => {
	it('weights a recent play above an old one with the same count', () => {
		const recent = track({ playCount: 3, lastPlayedAt: '2026-11-26T12:00:00.000Z' });
		const old = track({ playCount: 3, lastPlayedAt: '2026-06-01T12:00:00.000Z' });
		expect(playWeight(recent, NOW)).toBeGreaterThan(playWeight(old, NOW));
	});

	it('treats an unplayed track as no signal at all', () => {
		expect(playWeight(track({ playCount: 0 }), NOW)).toBe(0);
	});
});
