import { describe, expect, it } from 'vitest';
import { hashSeed, mulberry32, pickRadioCards } from './radio.js';
import type { MusicTrackCard } from './track-cards.js';

function card(id: string, artistId: string, artistName: string): MusicTrackCard {
	return {
		id,
		title: id,
		artistId,
		artistName,
		albumId: `album-${artistId}`,
		albumTitle: `album-${artistId}`,
		year: 2020,
		duration: 180,
		discNumber: 1,
		trackNumber: 1,
		position: 1,
		hasFile: true,
		streamSource: null,
		coverUrl: null
	};
}

function cards(artistId: string, count: number): MusicTrackCard[] {
	return Array.from({ length: count }, (_, index) =>
		card(`${artistId}-t${index}`, artistId, artistId)
	);
}

describe('radio PRNG', () => {
	it('is deterministic for the same seed string', () => {
		expect(hashSeed('2026-12-25:artist:abc')).toBe(hashSeed('2026-12-25:artist:abc'));
		expect(hashSeed('a')).not.toBe(hashSeed('b'));
		const first = mulberry32(hashSeed('x'));
		const second = mulberry32(hashSeed('x'));
		expect([first(), first(), first()]).toEqual([second(), second(), second()]);
	});
});

describe('pickRadioCards', () => {
	it('starts with the seed artist and caps every artist', () => {
		const pool = [
			...cards('seed', 8),
			...cards('sim1', 6),
			...cards('sim2', 6),
			...cards('gen1', 6)
		];
		const picked = pickRadioCards({
			cards: pool,
			seedArtistId: 'seed',
			similarArtistIds: ['sim1', 'sim2'],
			genreArtistIds: ['gen1'],
			limit: 9,
			random: mulberry32(1)
		});
		expect(picked).toHaveLength(9);
		expect(picked[0].artistId).toBe('seed');
		const counts = new Map<string, number>();
		for (const item of picked) counts.set(item.artistId, (counts.get(item.artistId) ?? 0) + 1);
		expect(counts.get('seed')).toBeLessThanOrEqual(4);
		for (const [artistId, count] of counts) {
			if (artistId !== 'seed') expect(count).toBeLessThanOrEqual(2);
		}
		expect(new Set(picked.map((item) => item.id)).size).toBe(picked.length);
	});

	it('pulls from similar and genre pools when the seed artist is small', () => {
		const picked = pickRadioCards({
			cards: [...cards('seed', 1), ...cards('sim1', 3), ...cards('gen1', 3)],
			seedArtistId: 'seed',
			similarArtistIds: ['sim1'],
			genreArtistIds: ['gen1'],
			limit: 10,
			random: mulberry32(7)
		});
		expect(picked[0].artistId).toBe('seed');
		expect(new Set(picked.map((item) => item.artistId))).toEqual(new Set(['seed', 'sim1', 'gen1']));
		expect(picked.length).toBe(5);
	});

	it('returns only seed tracks when nothing else is in the library', () => {
		const picked = pickRadioCards({
			cards: cards('seed', 3),
			seedArtistId: 'seed',
			similarArtistIds: [],
			genreArtistIds: [],
			limit: 20,
			random: mulberry32(3)
		});
		expect(picked.map((item) => item.artistId)).toEqual(['seed', 'seed', 'seed']);
	});

	it('is stable across calls with the same random seed', () => {
		const pool = [...cards('seed', 4), ...cards('sim1', 4), ...cards('gen1', 4)];
		const args = {
			cards: pool,
			seedArtistId: 'seed',
			similarArtistIds: ['sim1'],
			genreArtistIds: ['gen1'],
			limit: 9
		};
		const a = pickRadioCards({ ...args, random: mulberry32(hashSeed('day:artist:1')) });
		const b = pickRadioCards({ ...args, random: mulberry32(hashSeed('day:artist:1')) });
		expect(a.map((item) => item.id)).toEqual(b.map((item) => item.id));
	});
});
