import { describe, expect, it } from 'vitest';

import { buildDiscoverQuery } from './discover.js';
import type { DiscoverParams } from './discover.js';

const baseParams: DiscoverParams = {
	type: 'all',
	page: '1',
	sortBy: 'popularity.desc',
	withWatchProviders: '',
	watchRegion: '',
	withNetworks: '',
	withGenres: '',
	withKeywords: '',
	withoutKeywords: '',
	withOriginalLanguage: null,
	minDate: null,
	maxDate: null,
	minRating: null,
	certification: null
};

function queryFor(
	endpoint: '/discover/movie' | '/discover/tv',
	overrides: Partial<DiscoverParams>
) {
	return new URLSearchParams(
		buildDiscoverQuery(endpoint, { ...baseParams, ...overrides }, '3').split('?')[1]
	);
}

describe('buildDiscoverQuery', () => {
	it('sends selected networks to the TV endpoint pipe-joined as OR', () => {
		const query = queryFor('/discover/tv', { withNetworks: '56,13' });
		expect(query.get('with_networks')).toBe('56|13');
	});

	it('never sends networks to the movie endpoint', () => {
		const query = queryFor('/discover/movie', { withNetworks: '56,13' });
		expect(query.has('with_networks')).toBe(false);
	});

	it('keeps certification on the movie endpoint only', () => {
		const movie = queryFor('/discover/movie', {
			certification: 'PG-13',
			sortBy: 'popularity.desc'
		});
		expect(movie.get('certification')).toBe('PG-13');

		const tv = queryFor('/discover/tv', { certification: 'PG-13' });
		expect(tv.has('certification')).toBe(false);
	});

	it('remaps sort and date field names for TV', () => {
		const query = queryFor('/discover/tv', {
			sortBy: 'primary_release_date.desc',
			minDate: '2020-01-01',
			maxDate: '2024-12-31'
		});
		expect(query.get('sort_by')).toBe('first_air_date.desc');
		expect(query.get('first_air_date.gte')).toBe('2020-01-01');
		expect(query.get('first_air_date.lte')).toBe('2024-12-31');
	});

	it('uses movie field names on the movie endpoint', () => {
		const query = queryFor('/discover/movie', {
			sortBy: 'primary_release_date.desc',
			minDate: '2020-01-01'
		});
		expect(query.get('sort_by')).toBe('primary_release_date.desc');
		expect(query.get('primary_release_date.gte')).toBe('2020-01-01');
		expect(query.get('first_air_date.gte')).toBeNull();
	});

	it('sends a release status to the movie endpoint only', () => {
		const movie = queryFor('/discover/movie', { releaseStatus: 'digital' });
		expect(movie.get('with_release_type')).toBe('4');
		expect(movie.get('release_date.lte')).toMatch(/^\d{4}-\d{2}-\d{2}$/);

		const tv = queryFor('/discover/tv', { releaseStatus: 'digital' });
		expect(tv.has('with_release_type')).toBe(false);
		expect(tv.has('region')).toBe(false);
	});

	it('asks for the dates of every country with a release status, as a card can show them', () => {
		expect(queryFor('/discover/movie', { releaseStatus: 'digital' }).get('region')).toBe('');
		// Otherwise the region is left to the global settings.
		expect(queryFor('/discover/movie', {}).has('region')).toBe(false);
	});

	it('applies the shared minimum vote count alongside a rating filter', () => {
		const query = queryFor('/discover/tv', { minRating: '7' });
		expect(query.get('vote_average.gte')).toBe('7');
		expect(query.get('vote_count.gte')).toBe('50');
	});
});

/**
 * TMDB reads the genre/provider operator out of the separator: comma = all of
 * them, pipe = any of them, and a value carrying both is not a syntax error -
 * it quietly returns a set matching neither. These pin the wire format.
 */
describe('multi-value operator', () => {
	const withGenres = (
		raw: string,
		endpoint: '/discover/movie' | '/discover/tv' = '/discover/movie'
	) => queryFor(endpoint, { withGenres: raw }).get('with_genres');

	it('sends genres pipe-joined when the URL asks for any of them', () => {
		expect(withGenres('28|35')).toBe('28|35');
	});

	it('sends genres comma-joined when the URL asks for all of them', () => {
		expect(withGenres('28,35')).toBe('28,35');
	});

	it('maps a TV composite genre to every movie genre it stands for, keeping the operator', () => {
		expect(withGenres('10765|35')).toBe('14|878|35');
		expect(withGenres('10765,35')).toBe('14,878,35');
	});

	it('maps movie genres onto the TV vocabulary, keeping the operator', () => {
		expect(withGenres('28|878', '/discover/tv')).toBe('10759|10765');
	});

	it('never emits a mixed list, whatever the operator or the mapping', () => {
		const cases: Array<[string, '/discover/movie' | '/discover/tv']> = [
			['10765|35', '/discover/movie'],
			['10765,35', '/discover/movie'],
			['28|12|878', '/discover/tv'],
			['28,12,878', '/discover/tv'],
			['28|35,12', '/discover/movie'],
			['10759|10765', '/discover/movie']
		];
		for (const [raw, endpoint] of cases) {
			const value = withGenres(raw, endpoint) ?? '';
			expect(value.includes(',') && value.includes('|')).toBe(false);
		}
	});

	it('applies the same operator to watch providers', () => {
		expect(
			queryFor('/discover/movie', { withWatchProviders: '8,9' }).get('with_watch_providers')
		).toBe('8,9');
		expect(
			queryFor('/discover/movie', { withWatchProviders: '8|9' }).get('with_watch_providers')
		).toBe('8|9');
	});

	it('keeps networks an OR list, as TMDB has no "airing on all of them" reading', () => {
		expect(queryFor('/discover/tv', { withNetworks: '56,13' }).get('with_networks')).toBe('56|13');
		expect(queryFor('/discover/tv', { withNetworks: '56|13' }).get('with_networks')).toBe('56|13');
	});
});
