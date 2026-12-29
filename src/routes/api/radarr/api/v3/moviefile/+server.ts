import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildMovieFilesForMovies } from '#lib/server/arr/movies.js';

/** GET /api/radarr/api/v3/moviefile?movieId=...&movieId=... - every file of the movies. */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const movieIds = event.url.searchParams
		.getAll('movieId')
		.map((value) => Number.parseInt(value, 10));
	if (movieIds.length === 0 || movieIds.some(Number.isNaN)) error(400, 'movieId is required');

	return Response.json(await buildMovieFilesForMovies(movieIds));
};
