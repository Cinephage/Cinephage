import { describe, expect, it } from 'vitest';
import type { RecentlyAddedMovie, RecentlyAddedSeries } from '#lib/types/dashboard.js';
import { latestAddition } from './latest-addition.js';

const movie = (id: string, added: string | null, backdropPath: string | null) =>
	({
		id,
		title: id,
		year: 1999,
		added,
		backdropPath,
		runtime: 136,
		genres: null
	}) as RecentlyAddedMovie;
const show = (id: string, added: string | null, backdropPath: string | null) =>
	({ id, title: id, year: 2024, added, backdropPath, genres: ['Drama'] }) as RecentlyAddedSeries;

describe('latestAddition', () => {
	it('takes the most recent of the movies and the series', () => {
		const latest = latestAddition({
			movies: [movie('older', '2026-12-01T10:00:00Z', '/a.jpg')],
			series: [show('newer', '2026-12-02T10:00:00Z', '/b.jpg')],
			albums: []
		});
		expect(latest).toMatchObject({ kind: 'tv', id: 'newer', runtime: null, genres: ['Drama'] });
	});

	it('passes over a title without a picture', () => {
		const latest = latestAddition({
			movies: [
				movie('no-picture', '2026-12-03T10:00:00Z', null),
				movie('picture', '2026-12-01T10:00:00Z', '/a.jpg')
			],
			series: [],
			albums: []
		});
		expect(latest).toMatchObject({ kind: 'movie', id: 'picture', genres: [] });
	});

	it('gives nothing when no title has one', () => {
		expect(latestAddition({ movies: [], series: [], albums: [] })).toBeNull();
		expect(latestAddition({ movies: [movie('a', null, null)], series: [], albums: [] })).toBeNull();
	});
});
