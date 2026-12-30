import { describe, expect, it } from 'vitest';
import type { MusicTrackCard } from './track-cards.js';
import { hashSeed, mulberry32, pickStationCards } from './station.js';

function card(id: string, artistId: string, trackNumber: number): MusicTrackCard {
	return {
		id,
		title: id,
		artistId,
		artistName: artistId,
		albumId: `album-${artistId}`,
		albumTitle: `album-${artistId}`,
		year: 2020,
		duration: 180,
		discNumber: 1,
		trackNumber,
		position: trackNumber,
		hasFile: true,
		streamSource: null,
		coverUrl: null
	};
}

function cards(artistId: string, count: number): MusicTrackCard[] {
	return Array.from({ length: count }, (_, index) =>
		card(`${artistId}-t${index}`, artistId, index + 1)
	);
}

describe('pickStationCards', () => {
	it('round-robins one pool across artists', () => {
		const picked = pickStationCards({
			cards: [...cards('a', 6), ...cards('b', 4)],
			pools: [['a', 'b']],
			pattern: [0],
			limit: 8,
			random: mulberry32(hashSeed('mix'))
		});
		expect(picked).toHaveLength(8);
		expect(
			picked.every((entry, index) => index === 0 || entry.artistId !== picked[index - 1].artistId)
		).toBe(true);
	});

	it('opens with the exact lead track and honours the lead and artist caps', () => {
		const picked = pickStationCards({
			cards: [...cards('seed', 10), ...cards('sim', 10)],
			pools: [['seed'], ['sim']],
			leadArtistId: 'seed',
			leadTrackId: 'seed-t7',
			leadCap: 4,
			artistCap: 2,
			pattern: [1, 1, 0],
			limit: 12,
			random: mulberry32(3)
		});
		expect(picked[0].id).toBe('seed-t7');
		const counts = new Map<string, number>();
		for (const entry of picked) counts.set(entry.artistId, (counts.get(entry.artistId) ?? 0) + 1);
		expect(counts.get('seed')).toBeLessThanOrEqual(4);
		expect(counts.get('sim')).toBeLessThanOrEqual(2);
		expect(new Set(picked.map((entry) => entry.id)).size).toBe(picked.length);
	});

	it('cycles the pool pattern and an artist belongs only to its first pool', () => {
		const picked = pickStationCards({
			cards: [...cards('a', 4), ...cards('b', 4), ...cards('c', 4)],
			pools: [['a'], ['b', 'a'], ['c']],
			pattern: [0, 1, 2],
			limit: 5,
			random: mulberry32(hashSeed('pattern'))
		});
		expect(picked.slice(0, 3).map((entry) => entry.artistId)).toEqual(['a', 'b', 'c']);
		expect(picked.slice(3).map((entry) => entry.artistId)).toEqual(['a', 'b']);
	});

	it('returns fewer tracks when the pools run dry instead of repeating', () => {
		const picked = pickStationCards({
			cards: [...cards('a', 2), ...cards('b', 1)],
			pools: [['a'], ['b'], ['missing']],
			pattern: [0, 1, 2],
			limit: 20,
			random: mulberry32(1)
		});
		expect(picked).toHaveLength(3);
		expect(new Set(picked.map((entry) => entry.id)).size).toBe(3);
	});

	it('drops cards already excluded and falls back to the lead artist when the lead track is gone', () => {
		const cardsWithExcluded = cards('seed', 4);
		const picked = pickStationCards({
			cards: cardsWithExcluded.filter((entry) => entry.id !== 'seed-t0'),
			pools: [['seed']],
			leadArtistId: 'seed',
			leadTrackId: 'seed-t0',
			limit: 3,
			random: mulberry32(2)
		});
		expect(picked).toHaveLength(3);
		expect(picked.every((entry) => entry.id !== 'seed-t0')).toBe(true);
		expect(picked[0].artistId).toBe('seed');
	});

	it('is stable for the same random seed and independent of input order', () => {
		const pool = [...cards('a', 3), ...cards('b', 3), ...cards('c', 3)];
		const args = { pools: [['a', 'b', 'c']], pattern: [0], limit: 7 };
		const first = pickStationCards({ ...args, cards: pool, random: mulberry32(hashSeed('day')) });
		const second = pickStationCards({
			...args,
			cards: pool.slice().reverse(),
			random: mulberry32(hashSeed('day'))
		});
		expect(first.map((entry) => entry.id)).toEqual(second.map((entry) => entry.id));
	});
});
