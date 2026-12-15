import { describe, expect, it } from 'vitest';
import { orderingFromColumns, orderingToColumns, sameOrdering } from './types.js';

describe('episode ordering columns', () => {
	it('round-trips every source through the two columns', () => {
		for (const ordering of [
			{ source: 'tmdb' },
			{ source: 'tmdb_group', groupId: '5f3a1c2b4d5e6f7a8b9c0d1e' },
			{ source: 'tvmaze' },
			{ source: 'tvdb' },
			{ source: 'imdb' }
		] as const) {
			const columns = orderingToColumns(ordering);
			expect(orderingFromColumns(columns.episodeOrdering, columns.episodeGroupId)).toEqual(
				ordering
			);
		}
	});

	it('keeps episode_group_id for TMDB groups only', () => {
		expect(orderingToColumns({ source: 'tvdb' })).toEqual({
			episodeOrdering: 'tvdb',
			episodeGroupId: null
		});
	});

	it('reads anything it cannot honour as TMDB order', () => {
		expect(orderingFromColumns('tmdb_group', null)).toEqual({ source: 'tmdb' });
		expect(orderingFromColumns('trakt', 'x')).toEqual({ source: 'tmdb' });
		expect(orderingFromColumns(null, null)).toEqual({ source: 'tmdb' });
	});

	it('compares group orderings by group id', () => {
		expect(
			sameOrdering({ source: 'tmdb_group', groupId: 'a' }, { source: 'tmdb_group', groupId: 'b' })
		).toBe(false);
		expect(sameOrdering({ source: 'tvmaze' }, { source: 'tvmaze' })).toBe(true);
		expect(sameOrdering({ source: 'tmdb' }, { source: 'tvdb' })).toBe(false);
	});
});
