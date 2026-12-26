/**
 * Replaces the server's `fetch`: TMDB answers from a small fixture, addresses
 * of this machine work, and everything else fails as it would offline. A test
 * therefore never depends on an API key, a quota or someone else's server.
 */

import { MOVIES } from './movies.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** @param {{ id: number, title: string, year: number }} movie */
function movieDetails({ id, title, year }) {
	return {
		id,
		title,
		original_title: title,
		original_language: 'en',
		overview: `${title}, a film that only exists in the browser tests.`,
		release_date: `${year}-03-01`,
		runtime: 95,
		status: 'Released',
		tagline: '',
		adult: false,
		popularity: 1,
		vote_average: 7,
		vote_count: 100,
		poster_path: null,
		backdrop_path: null,
		homepage: null,
		imdb_id: null,
		belongs_to_collection: null,
		budget: 0,
		revenue: 0,
		genres: [{ id: 18, name: 'Drama' }],
		genre_ids: [18],
		production_companies: [],
		production_countries: [{ iso_3166_1: 'US', name: 'United States of America' }],
		spoken_languages: [{ iso_639_1: 'en', english_name: 'English', name: 'English' }],
		credits: { cast: [], crew: [] },
		videos: { results: [] },
		images: { backdrops: [], posters: [], logos: [] },
		keywords: { keywords: [] },
		recommendations: { page: 1, results: [], total_pages: 0, total_results: 0 },
		similar: { page: 1, results: [], total_pages: 0, total_results: 0 },
		release_dates: { results: [] },
		'watch/providers': { results: {} },
		external_ids: { id, imdb_id: null }
	};
}

/** @param {URL} url */
function tmdbAnswer(url) {
	const [, id, part] = url.pathname.match(/^\/3\/movie\/(\d+)(?:\/(.+))?$/) ?? [];
	if (id) {
		const movie = MOVIES.find((candidate) => candidate.id === Number(id));
		if (!movie) return Response.json({ status_message: 'Not found' }, { status: 404 });
		if (!part) return Response.json(movieDetails(movie));
		if (part === 'external_ids') return Response.json({ id: movie.id, imdb_id: null });
		return Response.json({ id: movie.id, results: [], titles: [], translations: [] });
	}

	const query = url.pathname === '/3/search/movie' ? url.searchParams.get('query') : null;
	const results = query
		? MOVIES.filter((movie) => movie.title.toLowerCase() === query.toLowerCase()).map(movieDetails)
		: [];
	return Response.json({
		page: 1,
		results,
		total_pages: results.length ? 1 : 0,
		total_results: results.length
	});
}

/**
 * @param {typeof fetch} realFetch
 * @returns {typeof fetch}
 */
export function fakeFetch(realFetch) {
	return async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.hostname === 'api.themoviedb.org') return tmdbAnswer(url);
		if (LOCAL_HOSTS.has(url.hostname)) return realFetch(input, init);
		throw new TypeError(`fetch failed: no internet in the browser tests (${url.host})`);
	};
}
